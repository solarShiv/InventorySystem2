const prisma = require("../../../config/prismaClient");

const MAX_LIMIT = 100;
const STATUS = { PENDING: "Pending", APPROVED: "Approved", REJECT: "Reject" };

const toPositiveInt = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const clean = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

const serverError = (res, label, error) => {
  console.error(`❌ ${label}:`, error);
  return res.status(500).json({
    success: false,
    message: error.message || "Internal Server Error",
  });
};

// MySQL Json columns come back either parsed or as a string.
const safeParse = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

const RECORD_SELECT = {
  id: true,
  warehouseId: true,
  rawMaterialIssued: true,
  issuedBy: true,
  issuedAt: true,
  remarks: true,
  updatedAt: true,
  updatedBy: true,
  department: true,
  issuedToName: true,
  proof_video: true,
  equipment_id: true,
  status: true,
  equipment_id_rel: {
    select: {
      id: true,
      name: true,
      equipment_number: true,
      contractor_id: true,
      contractor_id_rel: { select: { id: true, name: true } },
    },
  },
  issuedByUser: { select: { id: true, name: true } },
  updatedByUser: { select: { id: true, name: true } },
};

// Flattens relations and normalises the Json column for the UI.
const shape = (r) => {
  const { equipment_id_rel, issuedByUser, updatedByUser, ...rest } = r;
  return {
    ...rest,
    rawMaterialIssued: safeParse(rest.rawMaterialIssued),
    equipmentName: equipment_id_rel?.name || null,
    equipmentNumber: equipment_id_rel?.equipment_number || null,
    contractorId: equipment_id_rel?.contractor_id || null,
    contractorName: equipment_id_rel?.contractor_id_rel?.name || null,
    issuedByName: issuedByUser?.name || null,
    updatedByName: updatedByUser?.name || null,
  };
};

/**
 * Validates the rawMaterialIssued array and merges duplicate ids.
 * Returns { items: Map<rawMaterialId, quantity> } or { error }.
 */
const normaliseMaterials = (rawMaterialIssued) => {
  if (!Array.isArray(rawMaterialIssued) || !rawMaterialIssued.length) {
    return { error: "rawMaterialIssued must be a non-empty array." };
  }

  const items = new Map();
  for (let i = 0; i < rawMaterialIssued.length; i++) {
    const row = rawMaterialIssued[i] || {};
    const rawMaterialId = clean(row.rawMaterialId);
    if (!rawMaterialId) {
      return { error: `rawMaterialId missing at index ${i}.` };
    }

    const quantity = Number(row.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return {
        error: `Invalid quantity for rawMaterialId ${rawMaterialId}.`,
      };
    }

    items.set(rawMaterialId, (items.get(rawMaterialId) || 0) + quantity);
  }
  return { items };
};

/**
 * Reads warehouse stock for the given materials and reports anything missing
 * or short. Returns { stockById } or { error } naming the first problem.
 */
const checkStock = async (db, warehouseId, items) => {
  const ids = [...items.keys()];

  const [materials, stocks] = await Promise.all([
    db.rawMaterial.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, unit: true },
    }),
    db.warehouseStock.findMany({
      where: { warehouseId, rawMaterialId: { in: ids } },
      select: { rawMaterialId: true, quantity: true, unit: true },
    }),
  ]);

  const materialById = new Map(materials.map((m) => [m.id, m]));
  const stockById = new Map(stocks.map((s) => [s.rawMaterialId, s]));

  for (const [rawMaterialId, quantity] of items) {
    const material = materialById.get(rawMaterialId);
    if (!material) {
      return { error: `Raw material ${rawMaterialId} not found.` };
    }

    const stock = stockById.get(rawMaterialId);
    if (!stock) {
      return {
        error: `${material.name || rawMaterialId} has no stock in this warehouse.`,
      };
    }

    if (Number(stock.quantity || 0) < quantity) {
      return {
        error:
          `Insufficient stock for ${material.name || rawMaterialId}. ` +
          `Available: ${Number(stock.quantity || 0)}, required: ${quantity}.`,
      };
    }
  }

  return { stockById, materialById };
};

/**
 * POST /direct-item-issue-approval/create    (Store)
 * Storekeeper records an issue against a piece of equipment. The record starts
 * Pending; warehouse stock is NOT touched until Purchase/Admin approves it.
 */
const createIssueRequest = async (req, res) => {
  try {
    const issuedBy = req.user?.id;
    const warehouseId = req.user?.warehouseId;

    if (!warehouseId) {
      return fail(res, 400, "Warehouse not assigned to storekeeper.");
    }

    const equipmentId = clean(req.body.equipment_id);
    if (!equipmentId) return fail(res, 400, "equipment_id is required.");

    const materials = normaliseMaterials(req.body.rawMaterialIssued);
    if (materials.error) return fail(res, 400, materials.error);

    const equipment = await prisma.equipment.findUnique({
      where: { id: equipmentId },
      select: { id: true, name: true },
    });
    if (!equipment) return fail(res, 404, "Equipment not found.");

    // Early feedback only - approval re-checks, because stock moves meanwhile.
    const stock = await checkStock(prisma, warehouseId, materials.items);
    if (stock.error) return fail(res, 409, stock.error);

    // Store names and units alongside the ids so approvers and list screens
    // can render the items without resolving every raw material again.
    const storedItems = [...materials.items].map(([rawMaterialId, quantity]) => {
      const material = stock.materialById.get(rawMaterialId);
      return {
        rawMaterialId,
        name: material?.name || null,
        unit: stock.stockById.get(rawMaterialId)?.unit || material?.unit || null,
        quantity,
      };
    });

    const record = await prisma.direct_item_issue_with_approval.create({
      data: {
        warehouseId,
        equipment_id: equipmentId,
        rawMaterialIssued: storedItems,
        issuedBy,
        issuedToName: clean(req.body.issuedToName),
        department: clean(req.body.department),
        remarks: clean(req.body.remarks),
        proof_video: clean(req.body.proof_video),
        status: STATUS.PENDING,
      },
      select: RECORD_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "Issue request created and sent for approval",
      data: shape(record),
    });
  } catch (error) {
    if (error.code === "P2003") {
      return fail(res, 400, "Invalid equipment linked to this request.");
    }
    return serverError(res, "Error creating issue request", error);
  }
};

/**
 * GET /direct-item-issue-approval/show    (Store, Purchase, Admin)
 * Store sees its own warehouse only; Purchase/Admin see every warehouse and
 * may narrow with ?warehouseId=.
 */
const getIssueRequests = async (req, res) => {
  try {
    const role = req.user?.role?.name;
    const status = clean(req.query.status);
    const equipmentId = clean(req.query.equipment_id);
    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);

    if (status && !Object.values(STATUS).includes(status)) {
      return fail(
        res,
        400,
        `status must be one of ${Object.values(STATUS).join(", ")}.`,
      );
    }

    const where = {};
    if (status) where.status = status;
    if (equipmentId) where.equipment_id = equipmentId;

    if (role === "Store") {
      if (!req.user?.warehouseId) {
        return fail(res, 400, "Warehouse not assigned to storekeeper.");
      }
      where.warehouseId = req.user.warehouseId;
    } else {
      const warehouseId = clean(req.query.warehouseId);
      if (warehouseId) where.warehouseId = warehouseId;
    }

    const [totalCount, records] = await Promise.all([
      prisma.direct_item_issue_with_approval.count({ where }),
      prisma.direct_item_issue_with_approval.findMany({
        where,
        skip: (pageNumber - 1) * pageSize,
        take: pageSize,
        orderBy: [{ issuedAt: "desc" }, { id: "desc" }],
        select: RECORD_SELECT,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Issue requests fetched successfully",
      data: records.map(shape),
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching issue requests", error);
  }
};

/**
 * GET /direct-item-issue-approval/:id    (Store, Purchase, Admin)
 */
const getIssueRequestById = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Request id is required.");

    const record = await prisma.direct_item_issue_with_approval.findUnique({
      where: { id },
      select: RECORD_SELECT,
    });

    if (!record) return fail(res, 404, "Issue request not found.");

    // A storekeeper may only read their own warehouse's requests.
    if (
      req.user?.role?.name === "Store" &&
      record.warehouseId !== req.user?.warehouseId
    ) {
      return fail(res, 403, "Unauthorized warehouse access.");
    }

    return res.status(200).json({
      success: true,
      message: "Issue request fetched successfully",
      data: shape(record),
    });
  } catch (error) {
    return serverError(res, "Error fetching issue request", error);
  }
};

/**
 * PUT /direct-item-issue-approval/:id/approve    (Purchase, Admin)
 * Claims the Pending record, then deducts the issued quantities from the
 * warehouse that raised it. Both steps share one transaction, so a stock
 * shortfall leaves the request Pending.
 */
const approveIssueRequest = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Request id is required.");

    const approvedBy = req.user?.id;

    const record = await prisma.direct_item_issue_with_approval.findUnique({
      where: { id },
      select: { id: true, status: true, warehouseId: true, rawMaterialIssued: true },
    });

    if (!record) return fail(res, 404, "Issue request not found.");
    if (record.status !== STATUS.PENDING) {
      return fail(res, 409, `Request is already ${record.status}.`);
    }
    if (!record.warehouseId) {
      return fail(res, 400, "Request has no warehouse, cannot deduct stock.");
    }

    const materials = normaliseMaterials(safeParse(record.rawMaterialIssued));
    if (materials.error) {
      return fail(res, 422, `Stored items are invalid: ${materials.error}`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      // Claim the record first: a second approver loses this race.
      const claimed = await tx.direct_item_issue_with_approval.updateMany({
        where: { id, status: STATUS.PENDING },
        data: { status: STATUS.APPROVED, updatedBy: approvedBy },
      });
      if (claimed.count !== 1) {
        throw Object.assign(new Error("Request was already decided."), {
          httpStatus: 409,
        });
      }

      // Conditional decrement - never lets stock go negative under a race.
      for (const [rawMaterialId, quantity] of materials.items) {
        const { count } = await tx.warehouseStock.updateMany({
          where: {
            warehouseId: record.warehouseId,
            rawMaterialId,
            quantity: { gte: quantity },
          },
          data: { quantity: { decrement: quantity } },
        });

        if (count !== 1) {
          const material = await tx.rawMaterial.findUnique({
            where: { id: rawMaterialId },
            select: { name: true },
          });
          throw Object.assign(
            new Error(
              `Insufficient stock for ${material?.name || rawMaterialId}; nothing was approved.`,
            ),
            { httpStatus: 409 },
          );
        }
      }

      return tx.direct_item_issue_with_approval.findUnique({
        where: { id },
        select: RECORD_SELECT,
      });
    });

    return res.status(200).json({
      success: true,
      message: "Issue request approved and stock deducted",
      data: shape(updated),
    });
  } catch (error) {
    if (error.httpStatus) return fail(res, error.httpStatus, error.message);
    return serverError(res, "Error approving issue request", error);
  }
};

/**
 * PUT /direct-item-issue-approval/:id/reject    (Purchase, Admin)
 * Marks the request Reject. No stock moves, because approval is what deducts.
 */
const rejectIssueRequest = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Request id is required.");

    const remarks = clean(req.body.remarks);
    const rejectedBy = req.user?.id;

    const record = await prisma.direct_item_issue_with_approval.findUnique({
      where: { id },
      select: { id: true, status: true },
    });

    if (!record) return fail(res, 404, "Issue request not found.");
    if (record.status !== STATUS.PENDING) {
      return fail(res, 409, `Request is already ${record.status}.`);
    }

    const data = { status: STATUS.REJECT, updatedBy: rejectedBy };
    if (remarks) data.remarks = remarks;

    const { count } = await prisma.direct_item_issue_with_approval.updateMany({
      where: { id, status: STATUS.PENDING },
      data,
    });
    if (count !== 1) return fail(res, 409, "Request was already decided.");

    const updated = await prisma.direct_item_issue_with_approval.findUnique({
      where: { id },
      select: RECORD_SELECT,
    });

    return res.status(200).json({
      success: true,
      message: "Issue request rejected",
      data: shape(updated),
    });
  } catch (error) {
    return serverError(res, "Error rejecting issue request", error);
  }
};

module.exports = {
  createIssueRequest,
  getIssueRequests,
  getIssueRequestById,
  approveIssueRequest,
  rejectIssueRequest,
};
