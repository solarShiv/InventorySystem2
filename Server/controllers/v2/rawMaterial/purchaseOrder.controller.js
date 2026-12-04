const prisma = require("../../../config/prismaClient");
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

    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);
    const skip = (pageNumber - 1) * pageSize;

    const where = {};
    if (poNumber) where.poNumber = { contains: poNumber };
    if (company) where.companyName = { contains: company };
    if (vendor) where.vendorName = { contains: vendor };
    if (itemName) where.items = { some: { itemName: { contains: itemName } } };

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


/**
 * PUT /v2/purchase/purchase-orders/:poId
 *
 * Update a Purchase Order (v2). Differences from the v1 updatePurchaseOrder:
 *  - warehouseName is re-resolved whenever warehouseId changes, so the id and the
 *    name can never drift apart (v1 wrote only the id, which made a warehouse
 *    change look like it had not saved).
 *  - refuses to touch a PO once anything has been received: the items are replaced
 *    on update, and PurchaseOrderReceipt.purchaseOrderItemId is an optional
 *    relation, so replacing a received item would silently NULL its receipt
 *    history and reset receivedQty to 0.
 *  - totals follow createPurchaseOrder2 exactly, so an edited PO adds up the same
 *    way a new one does. v1 skipped other charges in foreignGrandTotal and added
 *    foreign-currency other charges straight into the INR subtotal unconverted.
 *  - no extra user/role lookup: tokenVerification already checked the role.
 *
 * poNumber, poDate, financialYear and status are deliberately NOT updatable here.
 */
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

module.exports = {
  getPOList,
  updatePurchaseOrder,
};
