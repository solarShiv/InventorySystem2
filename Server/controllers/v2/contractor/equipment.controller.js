const prisma = require("../../../config/prismaClient");

const MAX_LIMIT = 100;
const CONTACT_REGEX = /^\d{10}$/;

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

/**
 * Parses the optional rate. Accepts a number or a numeric string ("1200.50"
 * from a form). Absent, null or empty means "no rate", stored as null.
 * Returns { value } on success or { error } with the reason.
 */
const parseRate = (raw) => {
  if (
    raw === undefined ||
    raw === null ||
    (typeof raw === "string" && raw.trim() === "")
  ) {
    return { value: null };
  }
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) return { error: "Rate must be a number." };
  if (n < 0) return { error: "Rate cannot be negative." };
  return { value: n };
};

/**
 * Optional in-charge phone: null clears it, a value must be 10 digits.
 * Returns { value } or { error }.
 */
const parseOptionalContact = (raw, label) => {
  const value = clean(raw);
  if (!value) return { value: null };
  if (!CONTACT_REGEX.test(value)) {
    return { error: `${label} must be 10 digits without spaces.` };
  }
  return { value };
};

const EQUIPMENT_SELECT = {
  id: true,
  name: true,
  equipment_number: true,
  rate: true,
  usage_location: true,
  used_by: true,
  local_in_charge: true,
  local_in_charge_contact: true,
  hq_in_charge: true,
  hq_in_charge_contact: true,
  contractor_id: true,
  created_by: true,
  updated_by: true,
  created_at: true,
  updated_at: true,
  contractor_id_rel: { select: { id: true, name: true, contact: true } },
  equipment_created_by: { select: { id: true, name: true } },
  equipment_updated_by: { select: { id: true, name: true } },
};

// Flattens the relations into plain fields the UI can render directly.
const shape = (e) => {
  const {
    contractor_id_rel,
    equipment_created_by,
    equipment_updated_by,
    ...rest
  } = e;
  return {
    ...rest,
    contractorName: contractor_id_rel?.name || null,
    contractorContact: contractor_id_rel?.contact || null,
    createdByName: equipment_created_by?.name || null,
    updatedByName: equipment_updated_by?.name || null,
  };
};

/**
 * The DB enforces @@unique([contractor_id, equipment_number]); this pre-check
 * exists only to return a readable message instead of a raw P2002. Both paths
 * also catch P2002 for the concurrent-insert case.
 * excludeId skips the row being updated.
 */
const findDuplicateNumber = async (contractorId, equipmentNumber, excludeId) => {
  const where = {
    contractor_id: contractorId,
    equipment_number: equipmentNumber,
  };
  if (excludeId) where.NOT = { id: excludeId };
  return prisma.equipment.findFirst({ where, select: { id: true } });
};

/**
 * POST /equipment/create
 * Creates equipment under a contractor.
 */
const createEquipment = async (req, res) => {
  try {
    const name = clean(req.body.name);
    const equipmentNumber = clean(req.body.equipment_number);
    const contractorId = clean(req.body.contractor_id);
    const performedBy = req.user?.id;

    if (!name || !equipmentNumber || !contractorId) {
      return fail(
        res,
        400,
        "Equipment name, equipment number and contractor are required.",
      );
    }

    const rate = parseRate(req.body.rate);
    if (rate.error) return fail(res, 400, rate.error);

    const localContact = parseOptionalContact(
      req.body.local_in_charge_contact,
      "Local in-charge contact",
    );
    if (localContact.error) return fail(res, 400, localContact.error);

    const hqContact = parseOptionalContact(
      req.body.hq_in_charge_contact,
      "HQ in-charge contact",
    );
    if (hqContact.error) return fail(res, 400, hqContact.error);

    const contractor = await prisma.contractor.findUnique({
      where: { id: contractorId },
      select: { id: true },
    });
    if (!contractor) return fail(res, 404, "Contractor not found.");

    const duplicate = await findDuplicateNumber(contractorId, equipmentNumber);
    if (duplicate) {
      return fail(
        res,
        409,
        `Equipment number '${equipmentNumber}' already exists for this contractor.`,
      );
    }

    const equipment = await prisma.equipment.create({
      data: {
        name,
        equipment_number: equipmentNumber,
        rate: rate.value,
        usage_location: clean(req.body.usage_location),
        used_by: clean(req.body.used_by),
        local_in_charge: clean(req.body.local_in_charge),
        local_in_charge_contact: localContact.value,
        hq_in_charge: clean(req.body.hq_in_charge),
        hq_in_charge_contact: hqContact.value,
        contractor_id: contractorId,
        created_by: performedBy,
      },
      select: EQUIPMENT_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "Equipment created successfully",
      data: shape(equipment),
    });
  } catch (error) {
    if (error.code === "P2002") {
      return fail(
        res,
        409,
        "Equipment number already exists for this contractor.",
      );
    }
    if (error.code === "P2003") {
      return fail(res, 400, "Invalid contractor linked to this equipment.");
    }
    return serverError(res, "Error creating equipment", error);
  }
};

/**
 * GET /equipment/show
 * Paginated list. ?search= matches name, equipment number or in-charge names.
 * ?contractor_id= narrows to one contractor.
 */
const getEquipments = async (req, res) => {
  try {
    const search = clean(req.query.search);
    const contractorId = clean(req.query.contractor_id);
    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);

    const where = {};
    if (contractorId) where.contractor_id = contractorId;
    if (search) {
      where.OR = [
        { name: { contains: search } },
        { equipment_number: { contains: search } },
        { usage_location: { contains: search } },
        { used_by: { contains: search } },
        { local_in_charge: { contains: search } },
        { hq_in_charge: { contains: search } },
      ];
    }

    const [totalCount, equipments] = await Promise.all([
      prisma.equipment.count({ where }),
      prisma.equipment.findMany({
        where,
        skip: (pageNumber - 1) * pageSize,
        take: pageSize,
        orderBy: [{ created_at: "desc" }, { id: "desc" }],
        select: EQUIPMENT_SELECT,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Equipments fetched successfully",
      data: equipments.map(shape),
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching equipments", error);
  }
};

/**
 * GET /equipment/:id
 */
const getEquipmentById = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Equipment id is required.");

    const equipment = await prisma.equipment.findUnique({
      where: { id },
      select: EQUIPMENT_SELECT,
    });

    if (!equipment) return fail(res, 404, "Equipment not found.");

    return res.status(200).json({
      success: true,
      message: "Equipment fetched successfully",
      data: shape(equipment),
    });
  } catch (error) {
    return serverError(res, "Error fetching equipment", error);
  }
};

/**
 * PUT /equipment/:id
 * Partial update - only the fields present in the body are changed.
 * Send an optional text field as "" or null to clear it.
 */
const updateEquipment = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Equipment id is required.");

    const existing = await prisma.equipment.findUnique({
      where: { id },
      select: { id: true, contractor_id: true, equipment_number: true },
    });
    if (!existing) return fail(res, 404, "Equipment not found.");

    const data = {};

    if (req.body.name !== undefined) {
      const name = clean(req.body.name);
      if (!name) return fail(res, 400, "Equipment name cannot be empty.");
      data.name = name;
    }

    if (req.body.equipment_number !== undefined) {
      const equipmentNumber = clean(req.body.equipment_number);
      if (!equipmentNumber) {
        return fail(res, 400, "Equipment number cannot be empty.");
      }
      data.equipment_number = equipmentNumber;
    }

    if (req.body.rate !== undefined) {
      const rate = parseRate(req.body.rate);
      if (rate.error) return fail(res, 400, rate.error);
      data.rate = rate.value;
    }

    if (req.body.contractor_id !== undefined) {
      const contractorId = clean(req.body.contractor_id);
      if (!contractorId) return fail(res, 400, "Contractor cannot be empty.");
      const contractor = await prisma.contractor.findUnique({
        where: { id: contractorId },
        select: { id: true },
      });
      if (!contractor) return fail(res, 404, "Contractor not found.");
      data.contractor_id = contractorId;
    }

    if (req.body.local_in_charge_contact !== undefined) {
      const parsed = parseOptionalContact(
        req.body.local_in_charge_contact,
        "Local in-charge contact",
      );
      if (parsed.error) return fail(res, 400, parsed.error);
      data.local_in_charge_contact = parsed.value;
    }

    if (req.body.hq_in_charge_contact !== undefined) {
      const parsed = parseOptionalContact(
        req.body.hq_in_charge_contact,
        "HQ in-charge contact",
      );
      if (parsed.error) return fail(res, 400, parsed.error);
      data.hq_in_charge_contact = parsed.value;
    }

    for (const field of [
      "usage_location",
      "used_by",
      "local_in_charge",
      "hq_in_charge",
    ]) {
      if (req.body[field] !== undefined) data[field] = clean(req.body[field]);
    }

    if (!Object.keys(data).length) {
      return fail(res, 400, "No fields to update.");
    }

    // Re-check the per-contractor number guard against the post-update values.
    const nextContractorId = data.contractor_id ?? existing.contractor_id;
    const nextNumber = data.equipment_number ?? existing.equipment_number;
    if (
      nextContractorId !== existing.contractor_id ||
      nextNumber !== existing.equipment_number
    ) {
      const duplicate = await findDuplicateNumber(
        nextContractorId,
        nextNumber,
        id,
      );
      if (duplicate) {
        return fail(
          res,
          409,
          `Equipment number '${nextNumber}' already exists for this contractor.`,
        );
      }
    }

    data.updated_by = req.user?.id;

    const equipment = await prisma.equipment.update({
      where: { id },
      data,
      select: EQUIPMENT_SELECT,
    });

    return res.status(200).json({
      success: true,
      message: "Equipment updated successfully",
      data: shape(equipment),
    });
  } catch (error) {
    if (error.code === "P2002") {
      return fail(
        res,
        409,
        "Equipment number already exists for this contractor.",
      );
    }
    if (error.code === "P2025") return fail(res, 404, "Equipment not found.");
    if (error.code === "P2003") {
      return fail(res, 400, "Invalid contractor linked to this equipment.");
    }
    return serverError(res, "Error updating equipment", error);
  }
};

/**
 * DELETE /equipment/:id
 */
const deleteEquipment = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Equipment id is required.");

    await prisma.equipment.delete({ where: { id } });

    return res.status(200).json({
      success: true,
      message: "Equipment deleted successfully",
    });
  } catch (error) {
    if (error.code === "P2025") return fail(res, 404, "Equipment not found.");
    if (error.code === "P2003") {
      return fail(
        res,
        409,
        "Equipment is linked to other records and cannot be deleted.",
      );
    }
    return serverError(res, "Error deleting equipment", error);
  }
};

module.exports = {
  createEquipment,
  getEquipments,
  getEquipmentById,
  updateEquipment,
  deleteEquipment,
};
