const prisma = require("../../../config/prismaClient");
const { Prisma, PO_Type } = require("@prisma/client");
const Decimal = require("decimal.js");
const Warehouse = require("../../../models/serviceInventoryModels/warehouseSchema");
const { getGSTPercent, roundGrandTotal } = require("../../../util/poAmounts");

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

/**
 * container_details: array of `{ container_no, seal_no }`, sent either as an
 * array or as its JSON string. Unknown keys are dropped.
 *
 * @example [{ "container_no": 1, "seal_no": 12 }, { "container_no": 3, "seal_no": 22 }]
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

/* ------------------------------- handler --------------------------------- */

/** True when Prisma rejected a write on a unique constraint (e.g. boe_no). */
const isUniqueViolation = (error) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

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

    const duplicate = await prisma.po_import_detail.findUnique({
      where: { boe_no: data.boe_no },
      select: { id: true },
    });
    if (duplicate) return sendDuplicateBoe(res, data.boe_no);

    const purchaseOrder = await prisma.purchaseOrder.findUnique({
      where: { id: purchaseOrderId },
      select: { 
        id: true,
        type:true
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
    const importDetail = await prisma.po_import_detail.create({
      data: {
        ...data,
        purchase_order_id: purchaseOrder.id,
        created_by: userId,
      },
    });

    return res.status(201).json({
      success: true,
      message: "Import details saved successfully",
      data: importDetail,
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        errors: error.errors,
      });
    }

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
 *
 * Responses: 200 updated · 400 invalid input · 401 no user ·
 *            404 import details not found · 409 duplicate boe_no ·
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
    if (!Object.keys(data).length) {
      throw new ValidationError("No fields to update");
    }

    const [existing, boeOwner] = await Promise.all([
      prisma.po_import_detail.findUnique({
        where: { id: importDetailId },
        select: { id: true },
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

    const importDetail = await prisma.po_import_detail.update({
      where: { id: existing.id },
      data: {
        ...data,
        updated_by: userId,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Import details updated successfully",
      data: importDetail,
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        errors: error.errors,
      });
    }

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
 * Each record includes the creator's and last updater's id and name.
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
        ...detail,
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
