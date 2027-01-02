const prisma = require("../../../config/prismaClient");
const { Prisma, PO_Type } = require("@prisma/client");
const Decimal = require("decimal.js");
const Warehouse = require("../../../models/serviceInventoryModels/warehouseSchema");
const { getGSTPercent, roundGrandTotal } = require("../../../util/poAmounts");
const { getItemDescriptionMap, keyOf } = require("../../../util/itemDescription");

const MAX_LIMIT = 100;

const toPositiveInt = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const clean = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * GET PO list (v2) — same response shape as v1 getPOList, faster:
 *  - no extra user/role lookup (tokenVerification already checked the role)
 *  - count + page run in parallel
 *  - page POs are fetched first (small row), then items, receipts and the
 *    receivers' names are loaded in parallel with one IN query each
 *  - stable sort (createdAt, id) backed by the PurchaseOrder_createdAt_idx index
 */
const getPOList = async (req, res) => {
  try {
    const poNumber = clean(req.query.poNumber);
    const company = clean(req.query.company);
    const vendor = clean(req.query.vendor);
    const itemName = clean(req.query.itemName);
    const type = clean(req.query.type)?.toUpperCase() ?? null;

    if (type && !Object.values(PO_Type).includes(type)) {
      return res.status(400).json({
        success: false,
        message: `Invalid type. Allowed values: ${Object.values(PO_Type).join(", ")}`,
      });
    }

    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);
    const skip = (pageNumber - 1) * pageSize;

    const where = {};
    if (poNumber) where.poNumber = { contains: poNumber };
    if (company) where.companyName = { contains: company };
    if (vendor) where.vendorName = { contains: vendor };
    if (itemName) where.items = { some: { itemName: { contains: itemName } } };
    if (type) where.type = type;

    // 1. Count + current page in parallel
    const [totalCount, poList] = await Promise.all([
      prisma.purchaseOrder.count({ where }),
      prisma.purchaseOrder.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          id: true,
          poNumber: true,
          poDate: true,
          companyId: true,
          companyName: true,
          vendorId: true,
          vendorName: true,
          currency: true,
          foreignGrandTotal: true,
          grandTotal: true,
          status: true,
          type: true,
          expectedDeliveryDate: true,
          source_po_id: true,
        },
      }),
    ]);

    if (!poList.length) {
      return res.status(200).json({
        success: true,
        message: "PO list fetched successfully",
        data: [],
        pagination: {
          total: totalCount,
          page: pageNumber,
          limit: pageSize,
          totalPages: Math.ceil(totalCount / pageSize),
        },
      });
    }

    const poIds = poList.map((po) => po.id);

    // 2. Items + receipts for this page only, in parallel
    const [items, receipts] = await Promise.all([
      prisma.purchaseOrderItem.findMany({
        where: { purchaseOrderId: { in: poIds } },
        select: {
          id: true,
          purchaseOrderId: true,
          itemId: true,
          itemSource: true,
          itemName: true,
          unit: true,
          quantity: true,
          receivedQty: true,
          itemDetail: true,
          serial_no: true,
        },
      }),
      prisma.purchaseOrderReceipt.findMany({
        where: { purchaseOrderId: { in: poIds } },
        orderBy: { receivedDate: "desc" },
        select: {
          id: true,
          purchaseOrderId: true,
          purchaseOrderItemId: true,
          itemId: true,
          itemSource: true,
          itemName: true,
          receivedQty: true,
          goodQty: true,
          damagedQty: true,
          receivedDate: true,
          remarks: true,
          receivingBill: true,
          invoiceNumber: true,
          vehicleNumber: true,
          createdAt: true,
          createdBy: true,
        },
      }),
    ]);

    // 3. Receiver names: one query for the distinct users
    const userIds = [...new Set(receipts.map((r) => r.createdBy).filter(Boolean))];
    const users = userIds.length
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        })
      : [];
    const userName = new Map(users.map((u) => [u.id, u.name]));

    // 4. Group by PO in memory
    const itemsByPo = new Map();
    for (const { purchaseOrderId, ...item } of items) {
      if (!itemsByPo.has(purchaseOrderId)) itemsByPo.set(purchaseOrderId, []);
      itemsByPo.get(purchaseOrderId).push(item);
    }

    const receiptsByPo = new Map();
    for (const { purchaseOrderId, createdBy, ...receipt } of receipts) {
      if (!receiptsByPo.has(purchaseOrderId)) receiptsByPo.set(purchaseOrderId, []);
      receiptsByPo.get(purchaseOrderId).push({
        ...receipt,
        receivedBy: (createdBy && userName.get(createdBy)) || null,
      });
    }

    const data = poList.map((po) => ({
      ...po,
      items: itemsByPo.get(po.id) || [],
      receipts: receiptsByPo.get(po.id) || [],
      displayGrandTotal:
        po.currency === "INR" ? po.grandTotal : po.foreignGrandTotal,
    }));

    return res.status(200).json({
      success: true,
      message: "PO list fetched successfully",
      data,
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    console.error("Error fetching PO list (v2):", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Internal Server Error",
    });
  }
};

const updatePurchaseOrder = async (req, res) => {
  try {
    const { poId } = req.params;
    const {
      warehouseId,
      companyId,
      vendorId,
      gstType,
      items,
      remarks,
      paymentTerms,
      deliveryTerms,
      warranty,
      contactPerson,
      cellNo,
      currency,
      exchangeRate,
      expectedDeliveryDate,
      otherCharges = [],
    } = req.body;

    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "User not found" });
    }

    if (!poId) {
      return res.status(400).json({ success: false, message: "poId is required" });
    }
    if (!gstType) {
      return res.status(400).json({ success: false, message: "gstType is required" });
    }
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({
        success: false,
        message: "At least one item is required",
      });
    }

    // ================= PO + RECEIVING GUARD =================
    const existingPO = await prisma.purchaseOrder.findUnique({
      where: { id: poId },
      include: { items: true },
    });

    if (!existingPO) {
      return res.status(404).json({ success: false, message: "PO not found" });
    }

    if (["Cancelled", "Received"].includes(existingPO.status)) {
      return res.status(409).json({
        success: false,
        message: `PO is already ${existingPO.status} and can no longer be edited.`,
      });
    }

    // Updating replaces every PO item, which would orphan the receipts pointing at
    // them and reset receivedQty. So once goods have arrived, the PO is frozen.
    const receivedLine = existingPO.items.find(
      (i) => Number(i.receivedQty || 0) > 0,
    );
    if (receivedLine) {
      return res.status(409).json({
        success: false,
        message: `Cannot edit this PO: ${receivedLine.itemName} already has ${receivedLine.receivedQty} received. Cancel the receipt first.`,
      });
    }

    // ================= ITEM VALIDATION =================
    const isItemWise = gstType.includes("ITEMWISE");
    const isExempted = gstType.includes("EXEMPTED");

    for (const item of items) {
      if (!item.id || !item.name || !item.unit) {
        return res.status(400).json({
          success: false,
          message: "Each item must include id, name, and unit",
        });
      }

      if (!item.rate || !item.quantity || Number(item.quantity) <= 0) {
        return res.status(400).json({
          success: false,
          message: "Each item must have valid rate and quantity",
        });
      }

      if (isItemWise && (item.gstRate == null || item.gstRate === "")) {
        return res.status(400).json({
          success: false,
          message: "Each item must have gstRate for item-wise GST PO",
        });
      }

      if (!isItemWise && item.gstRate) {
        return res.status(400).json({
          success: false,
          message: "gstRate is only allowed when PO GST type is ITEMWISE",
        });
      }

      if (!item.serial_no || Number(item.serial_no) <= 0) {
        return res.status(400).json({
          success: false,
          message: "Serial number are required in item",
        });
      }
    }

    // ================= OTHER CHARGES =================
    // A single blank row is how the form says "no charges".
    const normalizedOtherCharges = [];
    const isBlankChargeRow =
      Array.isArray(otherCharges) &&
      otherCharges.length === 1 &&
      otherCharges[0]?.name === "" &&
      otherCharges[0]?.amount === "";

    if (!isBlankChargeRow && Array.isArray(otherCharges)) {
      for (const ch of otherCharges) {
        if (
          !ch?.name ||
          ch.name.trim() === "" ||
          ch.amount === "" ||
          ch.amount == null ||
          isNaN(ch.amount)
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Invalid otherCharges: name and amount are required for each charge",
          });
        }
        normalizedOtherCharges.push({
          name: ch.name.trim(),
          amount: new Decimal(ch.amount),
        });
      }
    }

    // ================= DATES =================
    if (expectedDeliveryDate) {
      const poDateOnly = new Date(existingPO.poDate);
      poDateOnly.setHours(0, 0, 0, 0);

      const expectedDateOnly = new Date(expectedDeliveryDate);
      if (Number.isNaN(expectedDateOnly.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Invalid expectedDeliveryDate",
        });
      }
      expectedDateOnly.setHours(0, 0, 0, 0);

      if (expectedDateOnly < poDateOnly) {
        return res.status(400).json({
          success: false,
          message:
            "Expected Delivery Date cannot be earlier than Purchase Order Date",
        });
      }
    }

    // ================= COMPANY / VENDOR =================
    const [company, vendor] = await Promise.all([
      prisma.company.findUnique({ where: { id: companyId || existingPO.companyId } }),
      prisma.vendor.findUnique({ where: { id: vendorId || existingPO.vendorId } }),
    ]);

    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }
    if (!vendor) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    // ================= WAREHOUSE (id AND name) =================
    const warehouseIdToUse = warehouseId || existingPO.warehouseId;
    let warehouseNameToUse = existingPO.warehouseName;

    if (warehouseId && String(warehouseId) !== String(existingPO.warehouseId)) {
      const warehouseData = await Warehouse.findById(warehouseId).catch(() => null);
      if (!warehouseData) {
        return res.status(404).json({ success: false, message: "Warehouse not found" });
      }
      warehouseNameToUse = warehouseData.warehouseName;
    }

    // ================= TOTALS =================
    const finalCurrency = currency || "INR";
    const finalExchangeRate =
      finalCurrency === "INR"
        ? new Decimal(1)
        : new Decimal(exchangeRate || 1).toDecimalPlaces(4, Decimal.ROUND_DOWN);

    let foreignSubTotal = new Decimal(0);
    let subTotalINR = new Decimal(0);
    let totalCGST = new Decimal(0);
    let totalSGST = new Decimal(0);
    let totalIGST = new Decimal(0);

    const normalItems = [];
    const itemWiseItems = [];

    const processedItems = items.map((item) => {
      const qty = new Decimal(item.quantity).toDecimalPlaces(4, Decimal.ROUND_DOWN);
      const rateForeign = new Decimal(item.rate).toDecimalPlaces(
        4,
        Decimal.ROUND_DOWN,
      );
      const amountForeign = rateForeign
        .mul(qty)
        .toDecimalPlaces(4, Decimal.ROUND_DOWN);
      const amountINR = amountForeign
        .mul(finalExchangeRate)
        .toDecimalPlaces(4, Decimal.ROUND_DOWN);

      foreignSubTotal = foreignSubTotal.plus(amountForeign);
      subTotalINR = subTotalINR.plus(amountINR);

      isItemWise ? itemWiseItems.push(item) : normalItems.push(item);

      return {
        itemId: item.id,
        itemSource: item.source,
        itemName: item.name,
        hsnCode: item.hsnCode || null,
        modelNumber: item.modelNumber || null,
        itemDetail: item.itemDetail || null,
        unit: item.unit,

        rateInForeign: finalCurrency !== "INR" ? rateForeign : null,
        amountInForeign: finalCurrency !== "INR" ? amountForeign : null,

        rate: new Decimal(item.rate),
        quantity: qty,
        serial_no: Number(item.serial_no),

        // Only an ITEMWISE PO carries per-item GST; the others are exempt or
        // charged at the PO level.
        gstRate: isItemWise
          ? new Decimal(item.gstRate).toDecimalPlaces(4, Decimal.ROUND_DOWN)
          : null,
        itemGSTType: isItemWise && !isExempted ? gstType : null,

        total: amountINR,
      };
    });

    // Other charges, converted to INR when the PO is in a foreign currency
    // (v1 added the foreign amount to the INR subtotal untouched).
    let otherChargesTotal = new Decimal(0);
    for (const ch of normalizedOtherCharges) {
      otherChargesTotal = otherChargesTotal
        .plus(new Decimal(ch.amount))
        .toDecimalPlaces(4, Decimal.ROUND_DOWN);
    }

    subTotalINR =
      finalCurrency === "INR"
        ? subTotalINR.plus(otherChargesTotal)
        : subTotalINR.plus(
            otherChargesTotal
              .mul(finalExchangeRate)
              .toDecimalPlaces(4, Decimal.ROUND_DOWN),
          );

    // PO-level GST
    const poGSTPercent = isItemWise || isExempted ? null : getGSTPercent(gstType);

    if (normalItems.length && poGSTPercent) {
      const normalTotalINR = subTotalINR;

      if (gstType.startsWith("LGST")) {
        totalCGST = totalCGST
          .plus(normalTotalINR.mul(poGSTPercent.div(200)))
          .toDecimalPlaces(4, Decimal.ROUND_DOWN);
        totalSGST = totalSGST
          .plus(normalTotalINR.mul(poGSTPercent.div(200)))
          .toDecimalPlaces(4, Decimal.ROUND_DOWN);
      } else if (gstType.startsWith("IGST")) {
        totalIGST = totalIGST
          .plus(normalTotalINR.mul(poGSTPercent.div(100)))
          .toDecimalPlaces(4, Decimal.ROUND_DOWN);
      }
    }

    // Item-wise GST
    if (isItemWise) {
      for (const item of itemWiseItems) {
        const totalINR = new Decimal(item.rate)
          .mul(item.quantity)
          .mul(finalExchangeRate)
          .toDecimalPlaces(4, Decimal.ROUND_DOWN);
        const rate = new Decimal(item.gstRate).toDecimalPlaces(
          4,
          Decimal.ROUND_DOWN,
        );

        if (gstType === "LGST_ITEMWISE") {
          totalCGST = totalCGST
            .plus(totalINR.mul(rate.div(200)))
            .toDecimalPlaces(4, Decimal.ROUND_DOWN);
          totalSGST = totalSGST
            .plus(totalINR.mul(rate.div(200)))
            .toDecimalPlaces(4, Decimal.ROUND_DOWN);
        } else if (gstType === "IGST_ITEMWISE") {
          totalIGST = totalIGST
            .plus(totalINR.mul(rate.div(100)))
            .toDecimalPlaces(4, Decimal.ROUND_DOWN);
        }
      }
    }

    const totalGST = totalCGST
      .plus(totalSGST)
      .plus(totalIGST)
      .toDecimalPlaces(4, Decimal.ROUND_DOWN);
    const grandTotalINR = roundGrandTotal(subTotalINR.plus(totalGST));

    // Other charges belong in the foreign totals too (v1 left them out).
    foreignSubTotal = foreignSubTotal
      .plus(otherChargesTotal)
      .toDecimalPlaces(4, Decimal.ROUND_DOWN);
    const foreignGrandTotal = roundGrandTotal(foreignSubTotal);

    const oldValue = JSON.parse(JSON.stringify(existingPO));

    // ================= WRITE =================
    const updatedPO = await prisma.$transaction(async (tx) => {
      // Re-check inside the tx: a receipt may have landed while we were validating.
      const fresh = await tx.purchaseOrder.findUnique({
        where: { id: poId },
        select: {
          status: true,
          items: { select: { itemName: true, receivedQty: true } },
        },
      });
      if (!fresh || ["Cancelled", "Received"].includes(fresh.status)) {
        throw Object.assign(
          new Error(`PO is already ${fresh?.status ?? "removed"} and can no longer be edited.`),
          { statusCode: 409 },
        );
      }
      const freshReceived = fresh.items.find(
        (i) => Number(i.receivedQty || 0) > 0,
      );
      if (freshReceived) {
        throw Object.assign(
          new Error(
            `Cannot edit this PO: ${freshReceived.itemName} was received while you were editing. Please refresh.`,
          ),
          { statusCode: 409 },
        );
      }

      await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: poId } });

      const po = await tx.purchaseOrder.update({
        where: { id: poId },
        data: {
          companyId: company.id,
          companyName: company.name,
          vendorId: vendor.id,
          vendorName: vendor.name,
          warehouseId: warehouseIdToUse,
          warehouseName: warehouseNameToUse,
          gstType,
          gstRate: poGSTPercent,
          currency: finalCurrency,
          exchangeRate: finalExchangeRate,
          foreignSubTotal,
          foreignGrandTotal,
          subTotal: subTotalINR.toDecimalPlaces(4, Decimal.ROUND_DOWN),
          totalCGST,
          totalSGST,
          totalIGST,
          totalGST,
          grandTotal: grandTotalINR,
          remarks,
          paymentTerms,
          deliveryTerms,
          warranty,
          contactPerson,
          cellNo,
          expectedDeliveryDate: expectedDeliveryDate
            ? new Date(expectedDeliveryDate)
            : existingPO.expectedDeliveryDate,
          otherCharges: normalizedOtherCharges,
          items: { create: processedItems },
        },
        include: { items: true },
      });

      await tx.auditLog.create({
        data: {
          entityType: "PurchaseOrder",
          entityId: po.id,
          action: "UPDATED",
          performedBy: userId,
          oldValue,
          newValue: po,
        },
      });

      return po;
    });

    return res.status(200).json({
      success: true,
      message: "Purchase Order updated successfully",
      data: updatedPO,
    });
  } catch (error) {
    console.error("Error updating PO (v2):", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Server error while updating PO",
    });
  }
};

/* ============================================================================
 * PO IMPORT DETAILS
 * ========================================================================== */

/**
 * Error raised for invalid client input. Carries a 400 status and, when
 * several fields fail, the full list so the client can fix them in one go.
 */
class ValidationError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = "ValidationError";
    this.statusCode = 400;
    this.errors = errors;
  }
}

/* ---------------------------- field parsers ------------------------------ */
// Each parser receives (value, field) and returns the value to persist, or
// throws a ValidationError. `undefined` (field not sent) never reaches a parser.

const isBlank = (value) =>
  value === null || (typeof value === "string" && value.trim() === "");

const parseText = (value, field) => {
  if (isBlank(value)) return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new ValidationError(`${field} must be a string`);
  }
  return String(value).trim();
};

const parseDate = (value, field) => {
  if (isBlank(value)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ValidationError(`${field} must be a valid date`);
  }
  return date;
};

const parseAmount = (value, field) => {
  if (isBlank(value)) return null;
  let amount;
  try {
    amount = new Decimal(value);
  } catch {
    throw new ValidationError(`${field} must be a valid number`);
  }
  if (!amount.isFinite() || amount.isNegative()) {
    throw new ValidationError(`${field} must be a non-negative number`);
  }
  return amount.toDecimalPlaces(2).toFixed(2);
};

const parseQuantity = (value, field) => {
  if (isBlank(value)) return null;
  const quantity = Number(value);
  if (!Number.isInteger(quantity) || quantity < 0) {
    throw new ValidationError(`${field} must be a non-negative integer`);
  }
  return quantity;
};

/** Keys required on every container_details entry. */
const CONTAINER_KEYS = Object.freeze(["container_no", "seal_no"]);

/** A container / seal number: a non-blank string or a finite number. */
const parseContainerValue = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
};

/** Item master an `item_id` belongs to: MySQL RawMaterial or Mongo SystemItem. */
const ITEM_SOURCES = Object.freeze(["mysql", "mongo"]);

/**
 * Optional `item_list` of a container (array or its JSON string): the name and
 * quantity of each item it carries. An item of the item master also has its
 * `item_id` and `source`; any other item has neither. Returns undefined when
 * not sent, so older containers keep their shape.
 */
const parseContainerItems = (value, path) => {
  if (value === undefined || isBlank(value)) return undefined;
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      throw new ValidationError(`${path} must be valid JSON`);
    }
  }
  if (!Array.isArray(list)) {
    throw new ValidationError(`${path} must be an array`);
  }
  return list.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ValidationError(`${itemPath} must be an object`);
    }
    const entry = {};
    const itemId =
      item.item_id === undefined
        ? null
        : parseText(item.item_id, `${itemPath}.item_id`);
    if (itemId !== null) {
      const source = clean(item.source);
      if (!ITEM_SOURCES.includes(source)) {
        throw new ValidationError(
          `${itemPath}.source must be one of: ${ITEM_SOURCES.join(", ")} when item_id is sent`,
        );
      }
      entry.item_id = itemId;
      entry.source = source;
    }
    for (const [key, parse] of [
      ["item_name", parseText],
      ["quantity", parseInvoiceQuantity],
    ]) {
      const parsed =
        item[key] === undefined ? null : parse(item[key], `${itemPath}.${key}`);
      if (parsed === null) {
        throw new ValidationError(`${itemPath}.${key} is required`);
      }
      entry[key] = parsed;
    }
    return entry;
  });
};

/**
 * container_details: array of `{ container_no, seal_no, item_list? }`, sent either
 * as an array or as its JSON string. Unknown keys are dropped.
 *
 * @example [{ "container_no": "MSKU1234567", "seal_no": "SL-12",
 *             "item_list": [
 *               // in the item master
 *               { "item_id": "ID", "source": "mongo", "item_name": "Laptop", "quantity": 60 },
 *               // not in the item master
 *               { "item_name": "Custom packing foam", "quantity": 12.5 }
 *             ] }]
 */
const parseContainerDetails = (value, field) => {
  if (isBlank(value)) return null;

  let containers = value;
  if (typeof containers === "string") {
    try {
      containers = JSON.parse(containers);
    } catch {
      throw new ValidationError(`${field} must be valid JSON`);
    }
  }

  if (!Array.isArray(containers)) {
    throw new ValidationError(`${field} must be an array of containers`);
  }

  return containers.map((container, index) => {
    if (!container || typeof container !== "object" || Array.isArray(container)) {
      throw new ValidationError(`${field}[${index}] must be an object`);
    }

    const entry = {};
    for (const key of CONTAINER_KEYS) {
      const parsed = parseContainerValue(container[key]);
      if (parsed === undefined) {
        throw new ValidationError(`${field}[${index}].${key} is required`);
      }
      entry[key] = parsed;
    }
    const itemList = parseContainerItems(
      container.item_list,
      `${field}[${index}].item_list`,
    );
    if (itemList) entry.item_list = itemList;
    return entry;
  });
};

/* --------------------------- field definitions --------------------------- */

/** Document references — stored as plain strings (URL / path), not uploads. */
const IMPORT_DOCUMENT_FIELDS = Object.freeze([
  "commercial_invoice_doc",
  "country_origin_doc",
  "packeging_list_doc",
  "house_bill_of_loading",
  "malter_bill_of_loading",
  "hss_aggrement_doc", // HSS third party
  "hss_invoice_doc", // HSS third party
  "hss_insurance_doc", // HSS third party
  "hss_sales_letter", // HSS third party
  "hss_purchase_letter", // HSS third party
  "space_cert_doc", // MOOWR
  "authority_letter_doc", // MOOWR
  "re_letter_doc", // MOOWR
  "transit_insurance_doc",
  "out_of_charge_copy_doc",
  "e_gate_pass_doc",
  "custome_permission_doc",
  "e_way_bill_doc",
  "lr_copy_doc",
  "lr_receiving_copy_doc",
]);

/** Writable po_import_detail columns mapped to the parser that sanitises them. */
const IMPORT_DETAIL_FIELD_PARSERS = Object.freeze({
  ...Object.fromEntries(IMPORT_DOCUMENT_FIELDS.map((field) => [field, parseText])),

  commercial_invoice_no: parseText,
  commercial_invoice_date: parseDate,
  commodity_discription: parseText,
  quantity: parseQuantity,
  unit: parseText,
  hbl_no: parseText,
  hbl_date: parseDate,
  mbl_no: parseText,
  mbl_date: parseDate,
  boe_no: parseText,
  boe_date: parseDate,
  ass_value: parseText,
  bcd_amount: parseAmount,
  gst_amount: parseAmount,
  sws_amount: parseAmount,
  e_way_bill: parseText,
  hss_invoice_no: parseText, // HSS third party (single)
  hss_invoice_date: parseDate, // HSS third party (single)
  hss_invoice_amount: parseAmount, // HSS third party (single)
  container_details: parseContainerDetails,
});

/**
 * Builds the Prisma `data` payload from the request body. Only whitelisted
 * fields are picked; every field is validated and all failures are reported
 * together.
 *
 * @param {Record<string, unknown>} body
 * @returns {Record<string, unknown>}
 * @throws {ValidationError}
 */
const buildImportDetailData = (body) => {
  const data = {};
  const errors = [];

  for (const [field, parse] of Object.entries(IMPORT_DETAIL_FIELD_PARSERS)) {
    if (body[field] === undefined) continue;
    try {
      const value = parse(body[field], field);
      // Prisma rejects a bare `null` on Json columns; DbNull stores SQL NULL.
      data[field] =
        field === "container_details" && value === null ? Prisma.DbNull : value;
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      errors.push({ field, message: error.message });
    }
  }

  if (errors.length) {
    throw new ValidationError("Invalid import details", errors);
  }
  return data;
};

/* ------------------------------- invoices -------------------------------- */

/** Invoice quantity, stored as DECIMAL(12, 3): e.g. 12.5 or "0.125". */
const parseInvoiceQuantity = (value, field) => {
  if (isBlank(value)) return null;
  let quantity;
  try {
    quantity = new Decimal(value);
  } catch {
    throw new ValidationError(`${field} must be a valid number`);
  }
  if (!quantity.isFinite() || quantity.isNegative()) {
    throw new ValidationError(`${field} must be a non-negative number`);
  }
  if (quantity.decimalPlaces() > 3) {
    throw new ValidationError(`${field} can have at most 3 decimal places`);
  }
  if (quantity.gte(1e9)) {
    throw new ValidationError(`${field} is too large`);
  }
  return quantity.toFixed();
};

/** Writable po_import_invoice columns mapped to their parser. */
const IMPORT_INVOICE_FIELD_PARSERS = Object.freeze({
  commercial_invoice_no: parseText,
  commercial_invoice_date: parseDate,
  item_id: parseText,
  source: parseText,
  commodity_description: parseText,
  quantity: parseInvoiceQuantity,
  unit: parseText,
});

/** NOT NULL columns: needed on a new invoice, never cleared on a saved one. */
const REQUIRED_INVOICE_FIELDS = Object.freeze(["item_id", "source", "quantity"]);

/**
 * Parses the optional `po_invoices` array (or its JSON string). An entry with
 * an `id` refers to a saved invoice; one without is a new invoice.
 *
 * @param {unknown} value
 * @returns {{ id: string | null, data: Record<string, unknown> }[] | undefined}
 *          undefined when `po_invoices` was not sent
 * @throws {ValidationError}
 */
const parseImportInvoices = (value) => {
  if (value === undefined) return undefined;

  let invoices = value;
  if (typeof invoices === "string") {
    try {
      invoices = JSON.parse(invoices);
    } catch {
      // Reported by the array check below.
    }
  }
  if (!Array.isArray(invoices)) {
    const message = "po_invoices must be an array";
    throw new ValidationError(message, [{ field: "po_invoices", message }]);
  }

  const errors = [];
  const seenIds = new Set();

  const parsed = invoices.map((invoice, index) => {
    const path = `po_invoices[${index}]`;
    const fail = (field, message) => errors.push({ field, message });

    if (!invoice || typeof invoice !== "object" || Array.isArray(invoice)) {
      fail(path, `${path} must be an object`);
      return null;
    }

    const id = clean(invoice.id);
    if (!id && invoice.id !== undefined && !isBlank(invoice.id)) {
      fail(`${path}.id`, `${path}.id must be a string`);
    }
    if (id && seenIds.has(id)) {
      fail(`${path}.id`, `${path}.id is sent more than once`);
    }
    seenIds.add(id);

    const data = {};
    for (const [field, parse] of Object.entries(IMPORT_INVOICE_FIELD_PARSERS)) {
      const fieldPath = `${path}.${field}`;
      const required = REQUIRED_INVOICE_FIELDS.includes(field);

      if (invoice[field] === undefined) {
        if (required && !id) fail(fieldPath, `${fieldPath} is required`);
        continue;
      }
      try {
        data[field] = parse(invoice[field], fieldPath);
        if (required && data[field] === null) {
          fail(fieldPath, `${fieldPath} is required`);
        }
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        fail(fieldPath, error.message);
      }
    }
    return { id, data };
  });

  if (errors.length) throw new ValidationError("Invalid import invoices", errors);
  return parsed;
};

/**
 * Checks the parsed invoices against the database: an `id` must be a saved
 * invoice of this import details record, and item_id + source must be an item
 * of the purchase order.
 *
 * @throws {ValidationError}
 */
const assertInvoicesMatchPO = (invoices, poItems, savedInvoices = []) => {
  const errors = [];
  const savedById = new Map(savedInvoices.map((saved) => [saved.id, saved]));
  const itemKey = (id, source) => `${source}:${id}`;
  const itemKeys = new Set(
    poItems.map((item) => itemKey(item.itemId, item.itemSource)),
  );

  invoices.forEach(({ id, data }, index) => {
    const path = `po_invoices[${index}]`;
    const saved = id ? savedById.get(id) : null;
    if (id && !saved) {
      errors.push({
        field: `${path}.id`,
        message: `${path}.id is not an invoice of this import details record`,
      });
      return;
    }

    const itemId = data.item_id ?? saved?.item_id;
    const source = data.source ?? saved?.source;
    // A saved invoice whose item is unchanged stays valid even if the PO's
    // items were edited later.
    if (saved && itemId === saved.item_id && source === saved.source) return;
    if (!itemKeys.has(itemKey(itemId, source))) {
      errors.push({
        field: `${path}.item_id`,
        message: `${path}: item_id and source do not match any item of this purchase order`,
      });
    }
  });

  if (errors.length) throw new ValidationError("Invalid import invoices", errors);
};

/** True when any container item refers to the item master by `item_id`. */
const hasContainerItemIds = (containers) =>
  Array.isArray(containers) &&
  containers.some(({ item_list }) => item_list?.some(({ item_id }) => item_id));

/**
 * A container item's optional `item_id` must exist in the item master named by
 * its `source`. Items already saved on this record stay valid even if the
 * master item was deleted later.
 *
 * @throws {ValidationError}
 */
const assertContainerItemsExist = async (containers, savedContainers) => {
  const savedKeys = new Set(
    (Array.isArray(savedContainers) ? savedContainers : []).flatMap((saved) =>
      (saved?.item_list ?? []).map((item) => keyOf(item.source, item.item_id)),
    ),
  );
  const toCheck = containers.flatMap(({ item_list = [] }, index) =>
    item_list.flatMap(({ item_id: itemId, source: itemSource }, itemIndex) =>
      itemId && !savedKeys.has(keyOf(itemSource, itemId))
        ? [
            {
              itemId,
              itemSource,
              path: `container_details[${index}].item_list[${itemIndex}]`,
            },
          ]
        : [],
    ),
  );
  if (!toCheck.length) return;

  const found = await getItemDescriptionMap(toCheck);
  const errors = toCheck
    .filter(({ itemId, itemSource }) => !found.has(keyOf(itemSource, itemId)))
    .map(({ itemSource, path }) => ({
      field: `${path}.item_id`,
      message: `${path}.item_id does not exist in the ${itemSource} item master`,
    }));
  if (errors.length) throw new ValidationError("Invalid import details", errors);
};

/** Writable po_import_item_sub_item columns, all NOT NULL. */
const IMPORT_SUB_ITEM_FIELD_PARSERS = Object.freeze({
  sub_item: parseText,
  unit: parseText,
  upload_quantity: parseInvoiceQuantity,
});

/** Length of the sub_item and unit columns (VARCHAR(191)). */
const MAX_SUB_ITEM_TEXT = 191;

/**
 * Parses the optional `sub_items` array of every invoice. An entry with an
 * `id` refers to a saved sub item; one without is new. Call it after
 * parseImportInvoices has accepted the same value.
 *
 * @param {unknown} value the `po_invoices` array or its JSON string
 * @returns {({ id: string | null, data: Record<string, unknown> }[] | null)[]}
 *          sub items per invoice, by position; null when not sent
 * @throws {ValidationError}
 */
const parseImportSubItems = (value) => {
  const invoices = typeof value === "string" ? JSON.parse(value) : value ?? [];
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });

  const parsed = invoices.map((invoice, invoiceIndex) => {
    const subItems = invoice.sub_items;
    if (subItems === undefined || subItems === null) return null;

    const listPath = `po_invoices[${invoiceIndex}].sub_items`;
    if (!Array.isArray(subItems)) {
      fail(listPath, `${listPath} must be an array`);
      return null;
    }

    const seenIds = new Set();
    const seenNames = new Set();
    return subItems.map((subItem, index) => {
      const path = `${listPath}[${index}]`;
      if (!subItem || typeof subItem !== "object" || Array.isArray(subItem)) {
        fail(path, `${path} must be an object`);
        return null;
      }

      const id = clean(subItem.id);
      if (!id && subItem.id !== undefined && !isBlank(subItem.id)) {
        fail(`${path}.id`, `${path}.id must be a string`);
      }
      if (id && !clean(invoice.id)) {
        fail(`${path}.id`, `${path}.id cannot be sent for a new invoice`);
      }
      if (id && seenIds.has(id)) {
        fail(`${path}.id`, `${path}.id is sent more than once`);
      }
      seenIds.add(id);

      const data = {};
      for (const [field, parse] of Object.entries(IMPORT_SUB_ITEM_FIELD_PARSERS)) {
        const fieldPath = `${path}.${field}`;
        if (id && subItem[field] === undefined) continue;
        try {
          data[field] = parse(subItem[field] ?? null, fieldPath);
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          fail(fieldPath, error.message);
          continue;
        }
        if (data[field] === null) {
          fail(fieldPath, `${fieldPath} is required`);
        } else if (
          parse === parseText &&
          data[field].length > MAX_SUB_ITEM_TEXT
        ) {
          fail(
            fieldPath,
            `${fieldPath} cannot be longer than ${MAX_SUB_ITEM_TEXT} characters`,
          );
        }
      }

      // Unique per invoice; MySQL compares names case-insensitively.
      const name = data.sub_item?.toLowerCase();
      if (name && seenNames.has(name)) {
        fail(
          `${path}.sub_item`,
          `${path}.sub_item '${data.sub_item}' is already added to this invoice`,
        );
      }
      seenNames.add(name);
      return { id, data };
    });
  });

  if (errors.length) throw new ValidationError("Invalid sub items", errors);
  return parsed;
};

/**
 * Checks the parsed sub items against the saved ones: an `id` must belong to
 * the same invoice, and names must stay unique within an invoice.
 *
 * @throws {ValidationError}
 */
const assertSubItemsMatchInvoices = (invoices, subItems, savedInvoices) => {
  const errors = [];
  const savedById = new Map(savedInvoices.map((saved) => [saved.id, saved]));

  invoices.forEach((invoice, invoiceIndex) => {
    if (!invoice.id || !subItems[invoiceIndex]) return;
    const savedNames = new Map(
      savedById
        .get(invoice.id)
        .po_import_item_sub_items.map((saved) => [saved.id, saved.sub_item]),
    );

    const seenNames = new Set();
    subItems[invoiceIndex].forEach(({ id, data }, index) => {
      const path = `po_invoices[${invoiceIndex}].sub_items[${index}]`;
      if (id && !savedNames.has(id)) {
        errors.push({
          field: `${path}.id`,
          message: `${path}.id is not a sub item of this invoice`,
        });
        return;
      }
      const subItem = data.sub_item ?? savedNames.get(id);
      const name = subItem.toLowerCase();
      if (seenNames.has(name)) {
        errors.push({
          field: `${path}.sub_item`,
          message: `${path}.sub_item '${subItem}' is already added to this invoice`,
        });
      }
      seenNames.add(name);
    });
  });

  if (errors.length) throw new ValidationError("Invalid sub items", errors);
};

/** Sub items for which nothing has been received yet; only these are deleted. */
const NOT_RECEIVED = Object.freeze({
  receive_quantity: 0,
  good_quantity: 0,
  damage_quantity: 0,
});

const isSubItemReceived = (subItem) =>
  Object.keys(NOT_RECEIVED).some((field) => Number(subItem[field]) !== 0);

/** Raised when a delete would remove goods that were already received. */
class ReceivedError extends Error {}

/** Invoices returned with an import details record, oldest first. */
const IMPORT_INVOICES_INCLUDE = Object.freeze({
  orderBy: [{ created_at: "asc" }, { id: "asc" }],
});

/** Invoices together with their sub items. */
const IMPORT_INVOICES_WITH_SUB_ITEMS = Object.freeze({
  ...IMPORT_INVOICES_INCLUDE,
  include: { po_import_item_sub_items: { orderBy: { sub_item: "asc" } } },
});

/** Returns the sub items of every invoice as `sub_items`. */
const shapeImportDetail = (detail) => ({
  ...detail,
  po_invoices: detail.po_invoices.map(
    ({ po_import_item_sub_items, ...invoice }) => ({
      ...invoice,
      sub_items: po_import_item_sub_items ?? [],
    }),
  ),
});

/** Invoice `create` payload, including its new sub items. */
const toInvoiceCreate = (invoice, subItems, { poId, userId }) => ({
  ...invoice.data,
  ...(subItems?.length && {
    po_import_item_sub_items: {
      create: subItems.map(({ data }) => ({
        ...data,
        po_id: poId,
        created_by: userId,
      })),
    },
  }),
});

/* ------------------------- HSS invoices (multi) -------------------------- */

/** Writable hss_multi_info columns, all NOT NULL. */
const HSS_MULTI_FIELD_PARSERS = Object.freeze({
  invoice_no: parseText,
  invoice_doc: parseText,
  date: parseDate,
  amount: parseAmount,
});

/** Length of the invoice_no and invoice_doc columns (VARCHAR(191)). */
const MAX_HSS_TEXT = 191;

/**
 * Parses the optional `hss_multis` array (or its JSON string): the invoices of
 * an HSS purchase through several parties. An entry with an `id` refers to a
 * saved invoice; one without is new.
 *
 * @param {unknown} value
 * @returns {{ id: string | null, data: Record<string, unknown> }[] | undefined}
 *          undefined when `hss_multis` was not sent
 * @throws {ValidationError}
 */
const parseHssMultis = (value) => {
  if (value === undefined) return undefined;

  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      // Reported by the array check below.
    }
  }
  if (!Array.isArray(list)) {
    const message = "hss_multis must be an array";
    throw new ValidationError(message, [{ field: "hss_multis", message }]);
  }

  const errors = [];
  const fail = (field, message) => errors.push({ field, message });
  const seenIds = new Set();

  const parsed = list.map((entry, index) => {
    const path = `hss_multis[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail(path, `${path} must be an object`);
      return null;
    }

    const id = clean(entry.id);
    if (!id && entry.id !== undefined && !isBlank(entry.id)) {
      fail(`${path}.id`, `${path}.id must be a string`);
    }
    if (id && seenIds.has(id)) {
      fail(`${path}.id`, `${path}.id is sent more than once`);
    }
    seenIds.add(id);

    const data = {};
    for (const [field, parse] of Object.entries(HSS_MULTI_FIELD_PARSERS)) {
      const fieldPath = `${path}.${field}`;
      if (id && entry[field] === undefined) continue;
      try {
        data[field] = parse(entry[field] ?? null, fieldPath);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        fail(fieldPath, error.message);
        continue;
      }
      if (data[field] === null) {
        fail(fieldPath, `${fieldPath} is required`);
      } else if (parse === parseText && data[field].length > MAX_HSS_TEXT) {
        fail(
          fieldPath,
          `${fieldPath} cannot be longer than ${MAX_HSS_TEXT} characters`,
        );
      }
    }
    return { id, data };
  });

  if (errors.length) throw new ValidationError("Invalid HSS invoices", errors);
  return parsed;
};

/**
 * Every `id` sent must be a saved HSS invoice of this import details record.
 *
 * @throws {ValidationError}
 */
const assertHssMultisMatch = (hssMultis, savedHssMultis) => {
  const savedIds = new Set(savedHssMultis.map(({ id }) => id));
  const errors = hssMultis.flatMap(({ id }, index) =>
    id && !savedIds.has(id)
      ? [
          {
            field: `hss_multis[${index}].id`,
            message: `hss_multis[${index}].id is not an HSS invoice of this import details record`,
          },
        ]
      : [],
  );
  if (errors.length) throw new ValidationError("Invalid HSS invoices", errors);
};

/** HSS invoices returned with an import details record, oldest first. */
const HSS_MULTIS_INCLUDE = Object.freeze({
  orderBy: [{ date: "asc" }, { id: "asc" }],
});

/* ------------------------------- handler --------------------------------- */

/** True when Prisma rejected a write on a unique constraint (e.g. boe_no). */
const isUniqueViolation = (error) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

/** Sub item names the database treats as equal although our check did not. */
const isDuplicateSubItem = (error) =>
  isUniqueViolation(error) && String(error.meta?.target).includes("sub_item");

const sendDuplicateSubItem = (res) =>
  res.status(409).json({
    success: false,
    message: "The same sub item is added twice to an invoice",
  });

/** 409 response for a boe_no that another import details record already uses. */
const sendDuplicateBoe = (res, boeNo) =>
  res.status(409).json({
    success: false,
    message: boeNo
      ? `BOE number ${boeNo} already exists`
      : "BOE number already exists",
    errors: [{ field: "boe_no", message: "boe_no already exists" }],
  });

/**
 * POST — create the import details record for a purchase order.
 *
 * Body: `purchase_order_id` and `boe_no` (both required) plus any
 * po_import_detail field. `boe_no` must be unique across all records.
 * Document fields take string references, not files.
 * `po_invoices` (optional) is an array of invoices saved with the record; each
 * needs item_id, source and quantity. An invoice may carry `sub_items`, the
 * parts its item arrives in; each needs sub_item (name), unit and
 * upload_quantity.
 * `hss_multis` (optional) is an array of HSS invoices; each needs invoice_no,
 * invoice_doc, date and amount.
 *
 * Responses: 201 created · 400 invalid input · 401 no user ·
 *            404 purchase order not found · 409 duplicate boe_no ·
 *            500 server error
 */
const insertImportDetails = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "User not found" });
    }

    const body = req.body ?? {};
    const purchaseOrderId = clean(body.purchase_order_id);

    const requiredErrors = [];
    if (!purchaseOrderId) {
      requiredErrors.push({
        field: "purchase_order_id",
        message: "purchase_order_id is required",
      });
    }
    if (isBlank(body.boe_no) || body.boe_no === undefined) {
      requiredErrors.push({ field: "boe_no", message: "boe_no is required" });
    }
    if (requiredErrors.length) {
      throw new ValidationError("Required fields are missing", requiredErrors);
    }

    const data = buildImportDetailData(body);
    const invoices = parseImportInvoices(body.po_invoices);
    if (invoices?.some(({ id }) => id)) {
      throw new ValidationError("New invoices cannot have an id");
    }
    const subItems = parseImportSubItems(body.po_invoices);
    const hasSubItems = subItems.some((list) => list?.length);
    const hssMultis = parseHssMultis(body.hss_multis);
    if (hssMultis?.some(({ id }) => id)) {
      throw new ValidationError("New HSS invoices cannot have an id");
    }

    const duplicate = await prisma.po_import_detail.findUnique({
      where: { boe_no: data.boe_no },
      select: { id: true },
    });
    if (duplicate) return sendDuplicateBoe(res, data.boe_no);

    const purchaseOrder = await prisma.purchaseOrder.findUnique({
      where: { id: purchaseOrderId },
      select: { 
        id: true,
        type:true,
        items: invoices?.length
          ? { select: { itemId: true, itemSource: true } }
          : false,
       },
    });
    if (!purchaseOrder) {
      return res
        .status(404)
        .json({ success: false, message: "Purchase order not found" });
    }
    if (purchaseOrder && purchaseOrder.type !=="IMPORT") {
      return res
        .status(404)
        .json({ success: false, message: "Document insert not allow in the domestic PO" });
    }
    if (invoices?.length) assertInvoicesMatchPO(invoices, purchaseOrder.items);
    if (hasContainerItemIds(data.container_details)) {
      await assertContainerItemsExist(data.container_details);
    }

    const importDetail = await prisma.po_import_detail.create({
      data: {
        ...data,
        purchase_order_id: purchaseOrder.id,
        created_by: userId,
        ...(invoices?.length && {
          po_invoices: {
            create: invoices.map((invoice, index) =>
              toInvoiceCreate(invoice, subItems[index], {
                poId: purchaseOrder.id,
                userId,
              }),
            ),
          },
        }),
        ...(hssMultis?.length && {
          hss_multis: { create: hssMultis.map(({ data: hss }) => hss) },
        }),
      },
      include: {
        po_invoices: hasSubItems
          ? IMPORT_INVOICES_WITH_SUB_ITEMS
          : IMPORT_INVOICES_INCLUDE,
        hss_multis: HSS_MULTIS_INCLUDE,
      },
    });

    return res.status(201).json({
      success: true,
      message: "Import details saved successfully",
      data: shapeImportDetail(importDetail),
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        errors: error.errors,
      });
    }

    if (isDuplicateSubItem(error)) return sendDuplicateSubItem(res);

    // Unique boe_no hit by a concurrent request after the duplicate check.
    if (isUniqueViolation(error)) return sendDuplicateBoe(res);

    console.error("[insertImportDetails]", error);
    return res.status(500).json({
      success: false,
      message: "Server error while saving import details",
    });
  }
};

/**
 * PUT — partially update an import details record.
 *
 * Params: `importDetailId`.
 * Body: any po_import_detail field. Only the fields sent are changed; send
 * `null` or `""` to clear one, except `boe_no`, which cannot be cleared and
 * must stay unique. `purchase_order_id` cannot be changed.
 * Document fields take string references, not files.
 * `po_invoices` (optional), when sent, is the full list of invoices: entries
 * with an `id` are updated, entries without one are added, and saved invoices
 * missing from the list are deleted with their sub items. Leave it out to keep
 * them unchanged. `sub_items` of an invoice works the same way. Invoices and
 * sub items with received goods cannot be deleted. `hss_multis` is also a full
 * list: `[]` deletes all HSS invoices, leaving it out keeps them unchanged.
 *
 * Responses: 200 updated · 400 invalid input · 401 no user ·
 *            404 import details not found · 409 duplicate boe_no or sub item,
 *            or deleting received goods ·
 *            500 server error
 */
const updateImportDetails = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "User not found" });
    }

    const importDetailId = clean(req.params.importDetailId);
    if (!importDetailId) {
      throw new ValidationError("importDetailId is required", [
        { field: "importDetailId", message: "importDetailId is required" },
      ]);
    }

    const body = req.body ?? {};
    // boe_no is required on the record: it may be changed, never cleared.
    if (body.boe_no !== undefined && isBlank(body.boe_no)) {
      throw new ValidationError("boe_no cannot be empty", [
        { field: "boe_no", message: "boe_no cannot be empty" },
      ]);
    }

    const data = buildImportDetailData(body);
    const invoices = parseImportInvoices(body.po_invoices);
    const subItems = invoices && parseImportSubItems(body.po_invoices);
    const hssMultis = parseHssMultis(body.hss_multis);
    if (!Object.keys(data).length && !invoices && !hssMultis) {
      throw new ValidationError("No fields to update");
    }
    const checkContainerItems = hasContainerItemIds(data.container_details);

    const [existing, boeOwner] = await Promise.all([
      prisma.po_import_detail.findUnique({
        where: { id: importDetailId },
        select: {
          id: true,
          ...(checkContainerItems && { container_details: true }),
          ...(hssMultis && { hss_multis: { select: { id: true } } }),
          ...(invoices && {
            purchase_order_id: true,
            po_invoices: {
              select: {
                id: true,
                item_id: true,
                source: true,
                po_import_item_sub_items: {
                  select: {
                    id: true,
                    sub_item: true,
                    receive_quantity: true,
                    good_quantity: true,
                    damage_quantity: true,
                  },
                },
              },
            },
            purchase_order: {
              select: { items: { select: { itemId: true, itemSource: true } } },
            },
          }),
        },
      }),
      data.boe_no
        ? prisma.po_import_detail.findUnique({
            where: { boe_no: data.boe_no },
            select: { id: true },
          })
        : null,
    ]);
    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Import details not found" });
    }
    if (boeOwner && boeOwner.id !== existing.id) {
      return sendDuplicateBoe(res, data.boe_no);
    }

    if (checkContainerItems) {
      await assertContainerItemsExist(
        data.container_details,
        existing.container_details,
      );
    }

    let hssWrites;
    if (hssMultis) {
      assertHssMultisMatch(hssMultis, existing.hss_multis);
      const keptHssIds = new Set(hssMultis.map(({ id }) => id));
      hssWrites = {
        deleteMany: {
          id: {
            in: existing.hss_multis
              .map(({ id }) => id)
              .filter((id) => !keptHssIds.has(id)),
          },
        },
        update: hssMultis
          .filter(({ id }) => id)
          .map(({ id, data: hss }) => ({ where: { id }, data: hss })),
        create: hssMultis.filter(({ id }) => !id).map(({ data: hss }) => hss),
      };
    }

    let invoiceWrites;
    const removedSubItems = [];
    const subItemUpdates = [];
    const newSubItems = [];
    if (invoices) {
      assertInvoicesMatchPO(
        invoices,
        existing.purchase_order.items,
        existing.po_invoices,
      );
      const keptIds = new Set(invoices.map(({ id }) => id));
      const removedInvoices = existing.po_invoices.filter(
        ({ id }) => !keptIds.has(id),
      );
      const removedIds = removedInvoices.map(({ id }) => id);

      assertSubItemsMatchInvoices(invoices, subItems, existing.po_invoices);
      const savedById = new Map(
        existing.po_invoices.map((saved) => [saved.id, saved]),
      );
      removedSubItems.push(
        ...removedInvoices.flatMap((saved) => saved.po_import_item_sub_items),
      );
      invoices.forEach((invoice, index) => {
        const list = subItems[index];
        if (!invoice.id || !list) return;
        const keptSubIds = new Set(list.map(({ id }) => id));
        removedSubItems.push(
          ...savedById
            .get(invoice.id)
            .po_import_item_sub_items.filter(({ id }) => !keptSubIds.has(id)),
        );
        for (const { id, data: subItem } of list) {
          if (!id) {
            newSubItems.push({
              ...subItem,
              po_import_invoice_id: invoice.id,
              po_id: existing.purchase_order_id,
              created_by: userId,
            });
          } else if (Object.keys(subItem).length) {
            subItemUpdates.push({
              where: { id },
              data: { ...subItem, updated_by: userId },
            });
          }
        }
      });
      if (removedSubItems.some(isSubItemReceived)) throw new ReceivedError();

      invoiceWrites = {
        deleteMany: { id: { in: removedIds } },
        update: invoices
          .filter(({ id }) => id)
          .map((invoice) => ({ where: { id: invoice.id }, data: invoice.data })),
        create: invoices.flatMap((invoice, index) =>
          invoice.id
            ? []
            : [
                toInvoiceCreate(invoice, subItems[index], {
                  poId: existing.purchase_order_id,
                  userId,
                }),
              ],
        ),
      };
    }

    // The record, its invoices and their sub items change together or not at all.
    const importDetail = await prisma.$transaction(
      async (tx) => {
        if (removedSubItems.length) {
          // The quantity condition guards against goods received since the check.
          const { count } = await tx.po_import_item_sub_item.deleteMany({
            where: {
              id: { in: removedSubItems.map(({ id }) => id) },
              ...NOT_RECEIVED,
            },
          });
          if (count !== removedSubItems.length) throw new ReceivedError();
        }
        // Renames go before inserts, so a freed name can be used again.
        for (const update of subItemUpdates) {
          await tx.po_import_item_sub_item.update(update);
        }
        if (newSubItems.length) {
          await tx.po_import_item_sub_item.createMany({ data: newSubItems });
        }
        return tx.po_import_detail.update({
          where: { id: existing.id },
          data: {
            ...data,
            updated_by: userId,
            ...(invoiceWrites && { po_invoices: invoiceWrites }),
            ...(hssWrites && { hss_multis: hssWrites }),
          },
          include: {
            po_invoices: IMPORT_INVOICES_WITH_SUB_ITEMS,
            hss_multis: HSS_MULTIS_INCLUDE,
          },
        });
      },
      { timeout: 15000 },
    );

    return res.status(200).json({
      success: true,
      message: "Import details updated successfully",
      data: shapeImportDetail(importDetail),
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        errors: error.errors,
      });
    }

    if (error instanceof ReceivedError) {
      return res.status(409).json({
        success: false,
        message:
          "Invoices or sub items with received goods cannot be deleted",
      });
    }

    if (isDuplicateSubItem(error)) return sendDuplicateSubItem(res);

    // Unique boe_no hit by a concurrent request after the duplicate check.
    if (isUniqueViolation(error)) return sendDuplicateBoe(res);

    console.error("[updateImportDetails]", error);
    return res.status(500).json({
      success: false,
      message: "Server error while updating import details",
    });
  }
};

/**
 * GET — list the import details records of a purchase order, newest first.
 *
 * Params: `poId`.
 * Each record includes its `po_invoices`, each with its `sub_items` (empty when
 * it has none), its `hss_multis`, and the creator's and last updater's id and
 * name.
 *
 * Responses: 200 list (empty when none saved yet) · 400 missing poId ·
 *            404 purchase order not found · 500 server error
 */
const getImportDetailsByPO = async (req, res) => {
  try {
    const purchaseOrderId = clean(req.params.poId);
    if (!purchaseOrderId) {
      throw new ValidationError("poId is required", [
        { field: "poId", message: "poId is required" },
      ]);
    }

    const userSummary = { select: { id: true, name: true } };

    const purchaseOrder = await prisma.purchaseOrder.findUnique({
      where: { id: purchaseOrderId },
      select: {
        id: true,
        type: true,
        poImportDetails: {
          orderBy: [{ created_at: "desc" }, { id: "desc" }],
          include: {
            po_import_created_by: userSummary,
            po_import_updated_by: userSummary,
            po_invoices: IMPORT_INVOICES_WITH_SUB_ITEMS,
            hss_multis: HSS_MULTIS_INCLUDE,
          },
        },
      },
    });
    if (!purchaseOrder) {
      return res
        .status(404)
        .json({ success: false, message: "Purchase order not found" });
    }

    const data = purchaseOrder.poImportDetails.map(
      ({ po_import_created_by, po_import_updated_by, ...detail }) => ({
        ...shapeImportDetail(detail),
        created_by_user: po_import_created_by,
        updated_by_user: po_import_updated_by,
      }),
    );

    return res.status(200).json({
      success: true,
      message: data.length
        ? "Import details fetched successfully"
        : "No import details found for this purchase order",
      purchase_order: { id: purchaseOrder.id, type: purchaseOrder.type },
      data,
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        errors: error.errors,
      });
    }

    console.error("[getImportDetailsByPO]", error);
    return res.status(500).json({
      success: false,
      message: "Server error while fetching import details",
    });
  }
};

module.exports = {
  getPOList,
  updatePurchaseOrder,
  insertImportDetails,
  updateImportDetails,
  getImportDetailsByPO,
};
