const prisma = require("../../../config/prismaClient");
const fs = require("fs/promises");
const path = require("path");
const Decimal = require("decimal.js");
const {
  AppError,
  prepareItems,
  mergeContainerStock,
  applyMongoStock,
  receiptResponse,
} = require("../../rawMaterialItemsController/storekeeperController");
const { getItemDescriptionMap, keyOf } = require("../../../util/itemDescription");

const QTY_EPSILON = 0.0001;
const RECEIVING_DOC_DIR = path.join(
  __dirname,
  "../../../uploads/purchaseOrder/receivingBill",
);
const RECEIVING_DOC_URL = "/uploads/purchaseOrder/receivingBill";
const VEHICLE_REQUIRED_WAREHOUSES = new Set(["Bhiwani", "Malanpur Warehouse"]);
const TX_OPTIONS = { maxWait: 10000, timeout: 30000 };

// How a received line affects warehouse stock.
//  "add"  -> increase stock of the receiving (this PO's) warehouse
//  "skip" -> resale whose goods were already counted when the source PO was received
const STOCK_MODE = { ADD: "add", SKIP: "skip" };

const itemKey = (itemSource, itemId) => `${itemSource}:${String(itemId)}`;
const normUnit = (u) => (u || "").toString().toLowerCase().trim();
const addsStock = (l) => l.goodQty > 0 && l.stockMode !== STOCK_MODE.SKIP;

/** Good quantity still to come. An item without sub items is never affected. */
const isSubItemPending = (subItem) =>
  Number(subItem.good_quantity) + QTY_EPSILON < Number(subItem.upload_quantity);

/**
 * Recomputes and persists PO status from its items' receivedQty. With
 * `checkSubItems` a PO is "Received" only once its sub items (if it has any)
 * are received too.
 */
const syncPoStatus = async (
  tx,
  purchaseOrderId,
  currentStatus,
  { checkSubItems = false } = {},
) => {
  const items = await tx.purchaseOrderItem.findMany({
    where: { purchaseOrderId },
    select: { quantity: true, receivedQty: true },
  });
  const subItems = checkSubItems
    ? await tx.po_import_item_sub_item.findMany({
        where: { po_id: purchaseOrderId },
        select: {
          upload_quantity: true,
          receive_quantity: true,
          good_quantity: true,
        },
      })
    : [];
  const allReceived =
    items.every(
      (i) =>
        Number(i.receivedQty || 0) + QTY_EPSILON >= Number(i.quantity || 0),
    ) && !subItems.some(isSubItemPending);
  const anyReceived =
    items.some((i) => Number(i.receivedQty || 0) > 0) ||
    subItems.some((i) => Number(i.receive_quantity) > 0);

  let newStatus = currentStatus;
  if (allReceived) newStatus = "Received";
  else if (anyReceived) newStatus = "PartiallyReceived";

  if (newStatus !== currentStatus) {
    await tx.purchaseOrder.update({
      where: { id: purchaseOrderId },
      data: { status: newStatus },
    });
  }
  return newStatus;
};

/**
 * Fetches + validates the source PO (rule 1). Returns null when the PO has no source.
 */
const loadSourcePo = async (po) => {
  const sourcePoId = po.source_po_id?.trim();
  if (!sourcePoId) return null;

  if (sourcePoId === po.id) {
    throw new AppError(400, "PO cannot be its own source PO.");
  }

  const sourcePo = await prisma.purchaseOrder.findUnique({
    where: { id: sourcePoId },
    include: { items: true },
  });

  if (!sourcePo) {
    throw new AppError(400, "Invalid source PO ID linked to this PO.");
  }
  if (sourcePo.status === "Cancelled") {
    throw new AppError(409, `Source PO ${sourcePo.poNumber} is cancelled.`);
  }
  if (!sourcePo.warehouseId) {
    throw new AppError(400, `Source PO ${sourcePo.poNumber} has no warehouse.`);
  }
  return sourcePo;
};

/**
 * Matches each received line with its item(s) in the source PO.
 */
const matchSourceItems = (lines, sourcePo) => {
  for (const l of lines) {
    if (l.goodQty <= 0) continue;

    const matches = sourcePo.items.filter(
      (s) => itemKey(s.itemSource, s.itemId) === itemKey(l.itemSource, l.itemId),
    );
    if (!matches.length) {
      throw new AppError(
        400,
        `${l.itemName} is not part of source PO ${sourcePo.poNumber}.`,
      );
    }
    if (matches.some((s) => normUnit(s.unit) !== l.poUnit)) {
      throw new AppError(
        400,
        `Unit of ${l.itemName} differs between this PO and source PO ${sourcePo.poNumber}.`,
      );
    }
    // The same item can appear on several lines (e.g. "safety jacket" twice
    // with different itemDetail). Try the source row that mirrors this line
    // first (same itemDetail, then same ordered qty), the rest after it.
    const detail = normDetail(l.poItem?.itemDetail);
    const qty = Number(l.poItem?.quantity || 0);
    const score = (s) =>
      (normDetail(s.itemDetail) === detail ? 2 : 0) +
      (Math.abs(Number(s.quantity || 0) - qty) <= QTY_EPSILON ? 1 : 0);
    l.sourceItems = [...matches].sort((a, b) => score(b) - score(a));
  }
};

const normDetail = (v) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

/**
 * Rule 2 (same or different warehouse): goods arrive once, so receiving this
 * PO also auto-receives the source PO. Stock is increased only once, and only
 * in this (resale) PO's warehouse; the source warehouse's stock is never touched.
 *  - source still pending >= goodQty -> mark source received + add stock here
 *  - source already fully received   -> stock already counted, don't add again
 *  - partially pending                -> ask the user to split the receipt
 */
const planSourceReceive = (lines, sourcePo) => {
  // Qty already allocated to each source row by earlier lines of this receipt,
  // so two lines with the same item never claim the same pending qty twice.
  const allocated = new Map();
  const freeOf = (s) =>
    Number(s.quantity || 0) -
    Number(s.receivedQty || 0) -
    (allocated.get(s.id) || 0);

  for (const l of lines) {
    l.stockMode = STOCK_MODE.ADD;
    l.sourceAllocations = [];
    if (l.goodQty <= 0) continue;

    const pending = l.sourceItems.reduce(
      (sum, s) => sum + Math.max(0, freeOf(s)),
      0,
    );

    if (pending <= QTY_EPSILON) {
      l.stockMode = STOCK_MODE.SKIP;
      continue;
    }

    if (pending + QTY_EPSILON < l.goodQty) {
      throw new AppError(
        409,
        `${l.itemName}: source PO ${sourcePo.poNumber} has only ${pending} pending (rest already received there). ` +
          `Receive ${pending} first, then the remaining quantity separately.`,
      );
    }

    let left = l.goodQty;
    for (const s of l.sourceItems) {
      if (left <= QTY_EPSILON) break;
      const free = freeOf(s);
      if (free <= QTY_EPSILON) continue;
      const qty = Math.min(free, left);
      l.sourceAllocations.push({ sourceItem: s, qty });
      allocated.set(s.id, (allocated.get(s.id) || 0) + qty);
      left -= qty;
    }
  }
};

/**
 * Rejects a receiving-document number that was already used on this vendor's bills.
 * Invoice / challan numbers are issued by the vendor, so the same number may
 * legitimately appear for two different vendors - but never twice for the same
 * vendor (same PO or another PO of that vendor).
 * `client` is prisma or a tx client, so it can run before and inside the tx.
 */
const assertDocNotDuplicate = async (client, po, field, value, label) => {
  const existing = await client.purchaseOrderBill.findFirst({
    where: {
      [field]: value,
      purchaseOrder: { vendorId: po.vendorId },
    },
    select: {
      purchaseOrderId: true,
      purchaseOrder: { select: { poNumber: true } },
    },
  });

  if (!existing) return;

  const samePo = existing.purchaseOrderId === po.id;
  throw new AppError(
    409,
    samePo
      ? `${label} ${value} has already been received against this PO.`
      : `${label} ${value} has already been received for this vendor against PO ${existing.purchaseOrder?.poNumber || existing.purchaseOrderId}.`,
  );
};

/** Duplicate guard for whichever documents this receipt carries. */
const assertReceivingDocsNotDuplicate = async (
  client,
  po,
  { invoiceNumber, challanNumber },
) => {
  if (invoiceNumber) {
    await assertDocNotDuplicate(
      client,
      po,
      "invoiceNumber",
      invoiceNumber,
      "Invoice",
    );
  }
  if (challanNumber) {
    await assertDocNotDuplicate(
      client,
      po,
      "challan_number",
      challanNumber,
      "Challan",
    );
  }
};

/** Sub item quantity: 0 when absent, at most 3 decimals (DECIMAL(12,3) columns). */
const parseSubItemQty = (value, field) => {
  if (value === undefined || value === null || value === "") {
    return new Decimal(0);
  }
  let qty;
  try {
    qty = new Decimal(value);
  } catch {
    throw new AppError(400, `${field} must be a valid number.`);
  }
  if (!qty.isFinite() || qty.isNegative()) {
    throw new AppError(400, `${field} must be a non-negative number.`);
  }
  if (qty.decimalPlaces() > 3) {
    throw new AppError(400, `${field} can have at most 3 decimal places.`);
  }
  return qty;
};

/**
 * Parses the optional `sub_items` of a receipt (array or its JSON string):
 * the good / damaged quantity of each sub item that arrived in THIS receipt.
 * Entries with nothing received are skipped.
 */
const parseReceivedSubItems = (value) => {
  if (value === undefined || value === null || value === "") return [];

  let entries = value;
  if (typeof entries === "string") {
    try {
      entries = JSON.parse(entries);
    } catch {
      throw new AppError(400, "Invalid sub_items JSON.");
    }
  }
  if (!Array.isArray(entries)) {
    throw new AppError(400, "sub_items must be an array.");
  }

  const seen = new Set();
  const received = [];
  entries.forEach((entry, index) => {
    const field = `sub_items[${index}]`;
    const id = entry?.id;
    if (typeof id !== "string" || !id) {
      throw new AppError(400, `${field}.id is required.`);
    }
    if (seen.has(id)) {
      throw new AppError(400, `${field}.id is sent more than once.`);
    }
    seen.add(id);

    const good = parseSubItemQty(entry.good_quantity, `${field}.good_quantity`);
    const damage = parseSubItemQty(
      entry.damage_quantity,
      `${field}.damage_quantity`,
    );
    if (good.isZero() && damage.isZero()) return;
    received.push({ id, good, damage });
  });
  return received;
};

/**
 * Adds this receipt's quantities to the saved sub items of one BOE. Like the
 * main items, only good quantity counts towards the limit (upload_quantity),
 * so damaged goods can be replaced later. Returns the new totals.
 */
const receiveSubItems = async (tx, received, { importDetailId, userId }) => {
  if (!received.length) return [];

  const saved = await tx.po_import_item_sub_item.findMany({
    where: {
      id: { in: received.map((r) => r.id) },
      po_import_invoice: { po_import_detail_id: importDetailId },
    },
    select: { id: true, sub_item: true, upload_quantity: true },
  });
  const savedById = new Map(saved.map((row) => [row.id, row]));

  for (const { id, good, damage } of received) {
    const row = savedById.get(id);
    if (!row) {
      throw new AppError(400, `Sub item ${id} does not belong to this BOE.`);
    }
    // Conditional increment, so concurrent receipts can't exceed the limit.
    const { count } = await tx.po_import_item_sub_item.updateMany({
      where: {
        id,
        upload_quantity: row.upload_quantity,
        ...(good.gt(0) && {
          good_quantity: {
            lte: new Decimal(row.upload_quantity).minus(good).toString(),
          },
        }),
      },
      data: {
        receive_quantity: { increment: good.plus(damage).toString() },
        good_quantity: { increment: good.toString() },
        damage_quantity: { increment: damage.toString() },
        updated_by: userId,
      },
    });
    if (count !== 1) {
      throw new AppError(409, `Over receiving sub item ${row.sub_item}.`);
    }
  }

  return tx.po_import_item_sub_item.findMany({
    where: { id: { in: received.map((r) => r.id) } },
    select: {
      id: true,
      sub_item: true,
      unit: true,
      upload_quantity: true,
      receive_quantity: true,
      good_quantity: true,
      damage_quantity: true,
    },
    orderBy: { sub_item: "asc" },
  });
};

const purchaseOrderReceivingBill = async (req, res) => {
  const userId = req.user?.id;
  const warehouseId = String(req.user?.warehouseId);
  const uploadedFilePaths = [];

  const deleteUploadedFiles = async () => {
    for (const filePath of uploadedFilePaths) {
      try {
        await fs.unlink(filePath);
      } catch (err) {
        console.error("⚠️ Failed to delete uploaded file:", err);
      }
    }
  };

  try {
    // ================= FILES (collected first so every failure path cleans up) =================
    const billFile = req.files?.billFile?.[0];
    const challanFile = req.files?.challanFile?.[0];
    for (const f of [billFile, challanFile]) {
      if (f) uploadedFilePaths.push(path.join(RECEIVING_DOC_DIR, f.filename));
    }

    // ================= PARSE BODY =================
    let rawItems = req.body.items;
    if (typeof rawItems === "string") {
      try {
        rawItems = JSON.parse(rawItems);
      } catch {
        throw new AppError(400, "Invalid items JSON.");
      }
    }

    const { purchaseOrderId, vehicleNumber } = req.body;
    const receivedSubItems = parseReceivedSubItems(req.body.sub_items);

    // A receipt may carry sub items only, e.g. the last parts of an item whose
    // own quantity is already fully received.
    if (receivedSubItems.length) rawItems = rawItems || [];

    // Normalised once (null when absent), so the duplicate checks and every
    // stored copy of these numbers always agree.
    const invoiceNumber = String(req.body.invoiceNumber || "").trim() || null;
    const challanNumber =
      String(req.body.challanNumber ?? req.body.challan_number ?? "").trim() ||
      null;

    if (
      !purchaseOrderId ||
      !Array.isArray(rawItems) ||
      (!rawItems.length && !receivedSubItems.length)
    ) {
      throw new AppError(400, "purchaseOrderId and items are required.");
    }

    // ================= INVOICE AND / OR CHALLAN =================
    // Each uploaded document must carry its own number. Whether a document is
    // required at all depends on the PO type (checked after the PO is loaded).
    if (billFile && !invoiceNumber) {
      throw new AppError(400, "invoiceNumber is required with InvoiceFile.");
    }
    if (challanFile && !challanNumber) {
      throw new AppError(400, "challanNumber is required with challanFile.");
    }

    // ================= FETCH + CHECK PO =================
    const po = await prisma.purchaseOrder.findUnique({
      where: { id: purchaseOrderId },
      include: { items: true },
    });

    if (!po) throw new AppError(404, "Purchase Order not found.");

    if (String(po.warehouseId) !== warehouseId) {
      throw new AppError(403, "Unauthorized warehouse access.");
    }

    if (VEHICLE_REQUIRED_WAREHOUSES.has(po.warehouseName) && !vehicleNumber) {
      throw new AppError(
        400,
        `vehicleNumber is required for ${po.warehouseName}.`,
      );
    }

    if (["Cancelled", "Received"].includes(po.status)) {
      throw new AppError(409, `PO already ${po.status}.`);
    }

    // ================= DOCUMENT REQUIRED? =================
    // Domestic PO: goods arrive against a tax invoice, a delivery challan, or
    // both - at least one file is required.
    // Import PO: the BOE number alone is enough; invoice / challan are optional.
    const isImport = po.type === "IMPORT";
    if (!isImport && !billFile && !challanFile) {
      throw new AppError(
        400,
        "An invoice file (billFile) or a challan file (challanFile) is required.",
      );
    }

    // ================= IMPORT PO: BOE (Bill of Entry) =================
    // An import PO is always received against one of its BOE records.
    if (!isImport && receivedSubItems.length) {
      throw new AppError(400, "sub_items can be received only on an import PO.");
    }
    let importDetail = null;
    if (isImport) {
      const boeNo =
        String(req.body.boeNo ?? "").trim() || null;
      if (!boeNo) {
        throw new AppError(400, "boeNo is required to receive an import PO.");
      }

      // boe_no is unique, so look it up on its own first, then check it
      // belongs to this PO.
      importDetail = await prisma.po_import_detail.findUnique({
        where: { boe_no: boeNo },
        select: { id: true, boe_no: true, purchase_order_id: true },
      });

      if (!importDetail) {
        throw new AppError(404, `BOE ${boeNo} does not exist.`);
      }
      if (importDetail.purchase_order_id !== po.id) {
        throw new AppError(
          400,
          `BOE ${boeNo} does not belong to PO ${po.poNumber}.`,
        );
      }
    }

    // ================= DUPLICATE INVOICE / CHALLAN =================
    await assertReceivingDocsNotDuplicate(prisma, po, {
      invoiceNumber,
      challanNumber,
    });

    // ================= VALIDATE + PREFETCH (all outside the transaction) =================
    const hasItemQty = rawItems.some(
      (raw) =>
        Number(raw?.goodQty || 0) !== 0 || Number(raw?.damagedQty || 0) !== 0,
    );
    const lines =
      hasItemQty || !receivedSubItems.length
        ? await prepareItems(rawItems, po)
        : [];
    for (const l of lines) l.stockMode = STOCK_MODE.ADD;

    // ================= SOURCE PO (resale) =================
    const sourcePo = await loadSourcePo(po); // rule 1
    if (sourcePo) {
      matchSourceItems(lines, sourcePo);
      planSourceReceive(lines, sourcePo); // rule 2 (same or different warehouse)
    }

    // ================= TRANSACTION (MySQL writes + Mongo last) =================
    const receiptResults = await prisma.$transaction(async (tx) => {
      // Re-check status inside the tx (guards against a concurrent receipt/cancel).
      const fresh = await tx.purchaseOrder.findUnique({
        where: { id: purchaseOrderId },
        select: { status: true },
      });
      if (!fresh || ["Cancelled", "Received"].includes(fresh.status)) {
        throw new AppError(409, `PO already ${fresh?.status ?? "removed"}.`);
      }

      // Re-check inside the tx (guards against the same document being submitted twice).
      await assertReceivingDocsNotDuplicate(tx, po, {
        invoiceNumber,
        challanNumber,
      });

      // 1. Bill (invoice file + number and / or challan file). An import PO
      //    received on BOE alone has no document, so no bill row is created.
      const hasDoc =
        billFile || challanFile || invoiceNumber || challanNumber;
      if (hasDoc) await tx.purchaseOrderBill.create({
        data: {
          purchaseOrderId,
          invoiceNumber,
          vehicleNumber: vehicleNumber || null,
          fileName: billFile?.filename || null,
          fileUrl: billFile ? `${RECEIVING_DOC_URL}/${billFile.filename}` : null,
          challan_number: challanNumber,
          challan_name: challanFile?.filename || null,
          challan_url: challanFile
            ? `${RECEIVING_DOC_URL}/${challanFile.filename}`
            : null,
          mimeType: billFile?.mimetype || challanFile?.mimetype || null,
          uploadedBy: userId,
        },
      });

      // 2. Receipts (single insert)
      const receivedDate = new Date();
      if (lines.length) await tx.purchaseOrderReceipt.createMany({
        data: lines.map((l) => ({
          purchaseOrderId,
          purchaseOrderItemId: l.purchaseOrderItemId,
          invoiceNumber,
          vehicleNumber: vehicleNumber || null,
          itemId: l.itemId,
          itemSource: l.itemSource,
          itemName: l.itemName,
          receivedQty: l.goodQty + l.damagedQty,
          goodQty: l.goodQty,
          damagedQty: l.damagedQty,
          remarks: l.remarks,
          createdBy: userId,
          receivedDate,
          po_import_detail_id: importDetail?.id ?? null,
        })),
      });

      // 3. PO item receivedQty: atomic conditional increment (race-safe over-receive guard)
      for (const l of lines) {
        if (l.goodQty <= 0) continue;
        const { count } = await tx.purchaseOrderItem.updateMany({
          where: {
            id: l.purchaseOrderItemId,
            receivedQty: { lte: l.orderedQty - l.goodQty + QTY_EPSILON },
          },
          data: { receivedQty: { increment: l.goodQty } },
        });
        if (count !== 1) {
          throw new AppError(
            409,
            `Over receiving ${l.itemName} (PO was updated by someone else, please refresh).`,
          );
        }
      }

      // 3a. Sub items of the BOE (import PO, optional)
      const subItemTotals = await receiveSubItems(tx, receivedSubItems, {
        importDetailId: importDetail?.id,
        userId,
      });

      // 3b. Rule 2: auto-receive the source PO too, whether its warehouse is the
      //     same or different (no stock change in the source warehouse).
      let sourceStatus = sourcePo?.status ?? null;
      if (sourcePo) {
        const allocations = lines.flatMap((l) =>
          (l.sourceAllocations || []).map((a) => ({ ...a, line: l })),
        );

        for (const a of allocations) {
          const ordered = Number(a.sourceItem.quantity || 0);
          const { count } = await tx.purchaseOrderItem.updateMany({
            where: {
              id: a.sourceItem.id,
              receivedQty: { lte: ordered - a.qty + QTY_EPSILON },
            },
            data: { receivedQty: { increment: a.qty } },
          });
          if (count !== 1) {
            throw new AppError(
              409,
              `Source PO ${sourcePo.poNumber} was updated by someone else for ${a.line.itemName}, please refresh.`,
            );
          }
        }

        if (allocations.length) {
          await tx.purchaseOrderReceipt.createMany({
            data: allocations.map((a) => ({
              purchaseOrderId: sourcePo.id,
              purchaseOrderItemId: a.sourceItem.id,
              invoiceNumber,
              vehicleNumber: vehicleNumber || null,
              itemId: a.line.itemId,
              itemSource: a.line.itemSource,
              itemName: a.line.itemName,
              receivedQty: a.qty,
              goodQty: a.qty,
              damagedQty: 0,
              remarks: `Auto-received via resale PO ${po.poNumber}`,
              createdBy: userId,
              receivedDate,
            })),
          });

          sourceStatus = await syncPoStatus(tx, sourcePo.id, sourcePo.status);
        }
      }

      // 4. Container-wise history (only for stock that is newly entering the system;
      //    SKIP lines were already counted via the source PO).
      const stockLines = lines.filter(
        (l) =>
          l.goodQty > 0 &&
          l.stockMode === STOCK_MODE.ADD &&
          Object.keys(l.stock).length,
      );
      if (stockLines.length) {
        const existing = await tx.item_container_wise_history.findMany({
          where: {
            item_id: { in: [...new Set(stockLines.map((l) => l.itemId))] },
            warehouse_id: warehouseId,
          },
        });
        const historyByItem = new Map();
        for (const h of existing) {
          if (!historyByItem.has(String(h.item_id))) {
            historyByItem.set(String(h.item_id), h);
          }
        }

        for (const l of stockLines) {
          const key = String(l.itemId);
          const current = historyByItem.get(key);

          if (current) {
            const merged = mergeContainerStock(
              current.stock_with_container,
              l.stock,
            );
            await tx.item_container_wise_history.update({
              where: { id: current.id },
              data: { stock_with_container: merged },
            });
            current.stock_with_container = merged;
          } else {
            const created = await tx.item_container_wise_history.create({
              data: {
                item_id: l.itemId,
                warehouse_id: warehouseId,
                stock_with_container: mergeContainerStock({}, l.stock),
              },
            });
            historyByItem.set(key, created);
          }
        }
      }

      // 5. Damaged stock (single insert)
      const damagedLines = lines.filter((l) => l.damagedQty > 0);
      if (damagedLines.length) {
        await tx.damagedStock.createMany({
          data: damagedLines.map((l) => ({
            purchaseOrderId,
            invoiceNumber,
            itemId: l.itemId,
            itemSource: l.itemSource,
            itemName: l.itemName,
            unit: l.poItem.unit,
            quantity: l.damagedQty,
            status: "Pending",
            remarks: l.remarks,
            createdBy: userId,
          })),
        });
      }

      // 6. MySQL warehouse stock
      for (const l of lines) {
        if (l.itemSource !== "mysql" || !addsStock(l)) continue;

        // Stock goes only into this (resale) PO's warehouse.
        await tx.warehouseStock.upsert({
          where: {
            warehouseId_rawMaterialId: {
              warehouseId,
              rawMaterialId: l.rawMaterialId,
            },
          },
          update: { quantity: { increment: l.baseQty } },
          create: {
            warehouseId,
            rawMaterialId: l.rawMaterialId,
            quantity: l.baseQty,
            unit: l.baseUnit,
          },
        });
      }

      // 7. PO status
      await syncPoStatus(tx, purchaseOrderId, fresh.status, {
        checkSubItems: isImport,
      });

      // 8. Mongo stock is NOT written here — see applyMongoStock (runs after commit).

      // 9. Audit log
      const results = lines.map((l) => ({
        itemId: l.itemId,
        itemName: l.itemName,
        goodQty: l.goodQty,
        damagedQty: l.damagedQty,
        remainingQty: l.orderedQty - l.totalReceived,
        stockMode: l.goodQty > 0 ? l.stockMode : null,
      }));

      const sourceInfo = sourcePo
        ? {
            sourcePoId: sourcePo.id,
            sourcePoNumber: sourcePo.poNumber,
            sourceWarehouseId: String(sourcePo.warehouseId),
            mode: "AUTO_RECEIVE_SOURCE",
            sourceStatus,
          }
        : null;

      await tx.auditLog.create({
        data: {
          entityType: "PurchaseOrder",
          entityId: purchaseOrderId,
          action: "RECEIVE_PO",
          performedBy: userId,
          oldValue: po,
          newValue: {
            receiptResults: results,
            source: sourceInfo,
            boeNo: importDetail?.boe_no ?? null,
            // What this receipt added; the table itself holds only totals.
            ...(receivedSubItems.length && {
              subItems: receivedSubItems.map(({ id, good, damage }) => ({
                id,
                good_quantity: good.toString(),
                damage_quantity: damage.toString(),
              })),
            }),
          },
        },
      });

      return {
        items: results,
        source: sourceInfo,
        boeNo: importDetail?.boe_no ?? null,
        sub_items: subItemTotals,
      };
    }, TX_OPTIONS);

    // MySQL committed — only now touch Mongo stock (never throws).
    const stockFailed = await applyMongoStock({
      warehouseId,
      lines: lines.filter((l) => l.itemSource === "mongo" && addsStock(l)),
      userId,
    });

    return receiptResponse(res, receiptResults, stockFailed);
  } catch (err) {
    console.error("❌ PO Receiving Error:", err);

    // Mongo is only written after commit, so nothing to undo there.
    await deleteUploadedFiles();

    let status = 500;
    let message = "PO receiving failed.";

    if (err instanceof AppError) {
      status = err.status;
      message = err.message;
    } else if (err?.name === "CastError") {
      status = 400;
      message = "Invalid item id.";
    } else if (err?.code === "P2028") {
      status = 503;
      message = "Server is busy, please retry.";
    }

    return res.status(status).json({ success: false, message });
  }
};
 // ----------- Get Pending POs For Receiving ----------------//
const getPendingPOsForReceiving = async (req, res) => {
  try {
    const warehouseId = req.user.warehouseId;

    // Optional search by Bill of Entry number (partial match, import POs only)
    const boeNo =
      typeof req.query.boeNo === "string" && req.query.boeNo.trim()
        ? req.query.boeNo.trim()
        : null;

    // 1️⃣ Fetch POs with all items
    const pos = await prisma.purchaseOrder.findMany({
      where: {
        warehouseId,
        status: {
          notIn: ["Cancelled", "Received", "Admin_Rejected"],
        },
        ...(boeNo && {
          poImportDetails: { some: { boe_no: { contains: boeNo } } },
        }),
      },
      include: {
        items: true,
        // All import details (BOE records) of the PO, newest first, with their
        // invoices and sub items. Empty for domestic POs.
        poImportDetails: {
          orderBy: { created_at: "desc" },
          include: {
            po_invoices: {
              orderBy: [{ created_at: "asc" }, { id: "asc" }],
              include: {
                po_import_item_sub_items: { orderBy: { sub_item: "asc" } },
              },
            },
          },
        },
      },
      orderBy: {
        poDate: "desc",
      },
    });

    // 2️⃣ Item descriptions (one query per DB) + the transfer links, in parallel.
    //    transferTargets = POs created OUT of these POs, i.e. these POs were
    //    transferred on; that is what is_transfer reports.
    const [descriptionMap, transferTargets] = await Promise.all([
      getItemDescriptionMap(pos.flatMap((po) => po.items)),
      pos.length
        ? prisma.purchaseOrder.findMany({
            where: { source_po_id: { in: pos.map((po) => po.id) } },
            select: {
              id: true,
              poNumber: true,
              status: true,
              warehouseName: true,
              source_po_id: true,
            },
          })
        : [],
    ]);

    const transferredToByPo = new Map();
    for (const { source_po_id, ...target } of transferTargets) {
      if (!transferredToByPo.has(source_po_id)) {
        transferredToByPo.set(source_po_id, []);
      }
      transferredToByPo.get(source_po_id).push(target);
    }

    // 3️⃣ Filter POs + Items in JS
    const pendingPOs = pos
      .map((po) => {
        // Items that have sub items still to be received
        const pendingSubItemKeys = new Set(
          po.poImportDetails
            .flatMap((detail) => detail.po_invoices)
            .filter((invoice) =>
              invoice.po_import_item_sub_items.some(isSubItemPending),
            )
            .map((invoice) => itemKey(invoice.source, invoice.item_id)),
        );

        // keep ONLY pending items (own quantity or sub items pending)
        const pendingItems = po.items.filter((item) => {
          const orderedQty = Number(item.quantity || 0);
          const receivedQty = Number(item.receivedQty || 0);
          return (
            receivedQty < orderedQty ||
            pendingSubItemKeys.has(itemKey(item.itemSource, item.itemId))
          );
        });

        // ❌ if nothing is pending, drop the PO
        if (!pendingItems.length && !pendingSubItemKeys.size) return null;

        // ✅ return PO with ONLY pending items
        const transferredTo = transferredToByPo.get(po.id) || [];

        return {
          id: po.id,
          poNumber: po.poNumber,
          companyId: po.companyId,
          companyName: po.companyName,
          vendorId: po.vendorId,
          vendorName: po.vendorName,
          warehouseId: po.warehouseId,
          warehouseName: po.warehouseName,
          poDate: po.poDate,
          expectedDeliveryDate: po.expectedDeliveryDate,
          status: po.status,
          approvalStatus: po.approvalStatus,
          source_po_id: po.source_po_id,
          type: po.type,
          // Full po_import_detail records (BOE, invoice, docs, containers…)
          // Each invoice carries its item's sub items ([] when it has none).
          importDetails: po.poImportDetails.map((detail) => ({
            ...detail,
            po_invoices: detail.po_invoices.map(
              ({ po_import_item_sub_items, ...invoice }) => ({
                ...invoice,
                sub_items: po_import_item_sub_items,
              }),
            ),
          })),
          // true on the PO that was transferred away (the source side).
          is_transfer: transferredTo.length > 0,
          transferredTo,
          items: pendingItems.map((item) => ({
            id: item.id,
            itemId: item.itemId,
            itemSource: item.itemSource,
            itemName: item.itemName,
            itemDetail:item.itemDetail,
            description:
              descriptionMap.get(keyOf(item.itemSource, item.itemId)) ?? null,
            hsnCode: item.hsnCode,
            modelNumber: item.modelNumber,
            unit: item.unit,
            quantity: item.quantity,
            receivedQty: item.receivedQty,
            pendingQty:
              Number(item.quantity || 0) - Number(item.receivedQty || 0),
          })),
        };
      })
      .filter(Boolean); // remove null POs

    return res.json({
      success: true,
      message: "Pending POs for receiving fetched successfully.",
      data: pendingPOs,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message || "Internal Server Error",
    });
  }
};

// ----------- Received Items (GRN) list with PO details ----------------//
const RECEIVED_MAX_LIMIT = 100;

const toPosInt = (v, fallback) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const cleanStr = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const toNum = (d) => (d == null ? null : Number(d));

// "2026-11-01" -> Date, or null if missing / invalid
const parseDate = (v, endOfDay = false) => {
  const s = cleanStr(v);
  if (!s) return null;
  const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  // A plain YYYY-MM-DD is a local (server time zone) day: start of day, or end of day for "to".
  const d = plain
    ? new Date(+plain[1], +plain[2] - 1, +plain[3], ...(endOfDay ? [23, 59, 59, 999] : [0, 0, 0, 0]))
    : new Date(s);
  if (Number.isNaN(d.getTime())) return undefined;
  // reject impossible dates like 2026-13-45 (JS would roll them over)
  if (plain && (d.getMonth() !== +plain[2] - 1 || d.getDate() !== +plain[3])) return undefined;
  return d;
};

/**
 * GET /v2/store-keeper/received-items
 *
 * Query (all optional):
 *  page, limit (max 100)          pagination
 *  sortOrder = desc | asc         by receivedDate (default desc = newest first)
 *  fromDate, toDate               receivedDate range (YYYY-MM-DD, "to" is inclusive)
 *                                 default: fromDate = today, toDate = open (no upper limit)
 *  poNumber, invoiceNumber, vehicleNumber, itemName, vendorName, companyName  (contains)
 *  itemSource = mongo | mysql
 *  poStatus                       PO status (e.g. PartiallyReceived, Received)
 *  purchaseOrderId                exact PO
 *  receivedBy                     user id of the receiver
 *  damaged = true                 only receipts with damagedQty > 0
 *
 * Store employees only; results are always limited to the user's own warehouse.
 */
const getReceivedItems = async (req, res) => {
  try {
    const q = req.query;

    const page = toPosInt(q.page, 1);
    const limit = Math.min(toPosInt(q.limit, 20), RECEIVED_MAX_LIMIT);
    const skip = (page - 1) * limit;
    const sortOrder = String(q.sortOrder).toLowerCase() === "asc" ? "asc" : "desc";

    // Default: fromDate = start of today, toDate open (no upper limit).
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const parsedFrom = parseDate(q.fromDate); // null = not given, undefined = invalid
    const fromDate = parsedFrom === null ? startOfToday : parsedFrom;
    const toDate = parseDate(q.toDate, true);
    if (fromDate === undefined || toDate === undefined) {
      return res.status(400).json({
        success: false,
        message: "Invalid fromDate / toDate. Use YYYY-MM-DD.",
      });
    }

    // Store employees only: always their own warehouse (never from the query).
    const warehouseId = req.user?.warehouseId ? String(req.user.warehouseId) : null;
    if (!warehouseId) {
      return res.status(400).json({
        success: false,
        message: "Warehouse not assigned to user.",
      });
    }

    // ---------- filters ----------
    const where = {};
    const poWhere = {};

    if (fromDate || toDate) {
      where.receivedDate = {};
      if (fromDate) where.receivedDate.gte = fromDate;
      if (toDate) where.receivedDate.lte = toDate;
    }

    const invoiceNumber = cleanStr(q.invoiceNumber);
    const vehicleNumber = cleanStr(q.vehicleNumber);
    const itemName = cleanStr(q.itemName);
    const itemSource = cleanStr(q.itemSource);
    const purchaseOrderId = cleanStr(q.purchaseOrderId);
    const receivedBy = cleanStr(q.receivedBy);

    if (invoiceNumber) where.invoiceNumber = { contains: invoiceNumber };
    if (vehicleNumber) where.vehicleNumber = { contains: vehicleNumber };
    if (itemName) where.itemName = { contains: itemName };
    if (itemSource) where.itemSource = itemSource;
    if (purchaseOrderId) where.purchaseOrderId = purchaseOrderId;
    if (receivedBy) where.createdBy = receivedBy;
    if (String(q.damaged).toLowerCase() === "true") where.damagedQty = { gt: 0 };

    const poNumber = cleanStr(q.poNumber);
    const vendorName = cleanStr(q.vendorName);
    const companyName = cleanStr(q.companyName);
    const poStatus = cleanStr(q.poStatus);

    if (warehouseId) poWhere.warehouseId = warehouseId;
    if (poNumber) poWhere.poNumber = { contains: poNumber };
    if (vendorName) poWhere.vendorName = { contains: vendorName };
    if (companyName) poWhere.companyName = { contains: companyName };
    if (poStatus) poWhere.status = poStatus;
    if (Object.keys(poWhere).length) where.purchaseOrder = poWhere;

    // ---------- count + page in parallel ----------
    const [total, receipts] = await Promise.all([
      prisma.purchaseOrderReceipt.count({ where }),
      prisma.purchaseOrderReceipt.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ receivedDate: sortOrder }, { id: sortOrder }],
        select: {
          id: true,
          itemId: true,
          itemSource: true,
          itemName: true,
          receivedQty: true,
          goodQty: true,
          damagedQty: true,
          receivedDate: true,
          remarks: true,
          invoiceNumber: true,
          vehicleNumber: true,
          purchaseOrderId: true,
          user: { select: { id: true, name: true } },
          purchaseOrderItem: {
            select: {
              id: true,
              unit: true,
              rate: true,
              gstRate: true,
              quantity: true,
              receivedQty: true,
              hsnCode: true,
              modelNumber: true,
            },
          },
          purchaseOrder: {
            select: {
              id: true,
              poNumber: true,
              poDate: true,
              status: true,
              companyId: true,
              companyName: true,
              vendorId: true,
              vendorName: true,
              warehouseId: true,
              warehouseName: true,
              currency: true,
              expectedDeliveryDate: true,
            },
          },
        },
      }),
    ]);

    // ---------- receiving document per (PO, invoice) for this page ----------
    const poIds = [...new Set(receipts.map((r) => r.purchaseOrderId).filter(Boolean))];
    const bills = poIds.length
      ? await prisma.purchaseOrderBill.findMany({
          where: { purchaseOrderId: { in: poIds } },
          orderBy: { createdAt: "desc" },
          select: {
            purchaseOrderId: true,
            invoiceNumber: true,
            fileUrl: true,
            challan_number: true,
            challan_url: true,
          },
        })
      : [];
    const billDoc = new Map();
    for (const b of bills) {
      const key = `${b.purchaseOrderId}|${b.invoiceNumber || ""}`;
      if (!billDoc.has(key)) billDoc.set(key, b); // latest first
    }

    const data = receipts.map((r) => {
      const bill = billDoc.get(`${r.purchaseOrderId}|${r.invoiceNumber || ""}`);
      const poItem = r.purchaseOrderItem;
      const orderedQty = toNum(poItem?.quantity);
      const totalReceivedQty = toNum(poItem?.receivedQty);
      return {
        id: r.id,
        receivedDate: r.receivedDate,
        invoiceNumber: r.invoiceNumber,
        vehicleNumber: r.vehicleNumber,
        billFileUrl: bill?.fileUrl || null,
        challanNumber: bill?.challan_number || null,
        challanFileUrl: bill?.challan_url || null,
        remarks: r.remarks,
        receivedBy: r.user ? { id: r.user.id, name: r.user.name } : null,

        item: {
          itemId: r.itemId,
          itemSource: r.itemSource,
          itemName: r.itemName,
          unit: poItem?.unit ?? null,
          hsnCode: poItem?.hsnCode ?? null,
          modelNumber: poItem?.modelNumber ?? null,
          rate: toNum(poItem?.rate),
          gstRate: toNum(poItem?.gstRate),
          receivedQty: toNum(r.receivedQty),
          goodQty: toNum(r.goodQty),
          damagedQty: toNum(r.damagedQty),
          orderedQty,
          totalReceivedQty, // across all receipts of this PO line
          pendingQty:
            orderedQty != null
              ? Math.max(orderedQty - (totalReceivedQty || 0), 0)
              : null,
        },

        purchaseOrder: r.purchaseOrder,
      };
    });

    return res.status(200).json({
      success: true,
      message: "Received items fetched successfully",
      data,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error("Error fetching received items:", err);
    if (err?.name === "PrismaClientValidationError") {
      return res.status(400).json({ success: false, message: "Invalid filter value." });
    }
    return res.status(500).json({
      success: false,
      message: err.message || "Internal Server Error",
    });
  }
};

module.exports = {
  purchaseOrderReceivingBill,
  getPendingPOsForReceiving,
  getReceivedItems,
};
