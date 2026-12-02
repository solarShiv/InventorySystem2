const prisma = require("../../../config/prismaClient");

const MAX_LIMIT = 100;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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

// Which unique column a P2002 collision came from.
const duplicateMessage = (error) => {
  const target = error?.meta?.target;
  const fields = Array.isArray(target)
    ? target.join(",")
    : String(target || "");
  if (fields.includes("email")) {
    return "A contractor with this email already exists.";
  }
  if (fields.includes("contact")) {
    return "A contractor with this contact number already exists.";
  }
  return "A contractor with these details already exists.";
};

const CONTRACTOR_SELECT = {
  id: true,
  name: true,
  contact: true,
  email: true,
  created_by: true,
  updated_by: true,
  created_at: true,
  updated_at: true,
  contractor_created_by: { select: { id: true, name: true } },
  contractor_updated_by: { select: { id: true, name: true } },
};

// Flattens the two User relations into plain createdByName / updatedByName.
const shape = (c) => {
  const { contractor_created_by, contractor_updated_by, ...rest } = c;
  return {
    ...rest,
    createdByName: contractor_created_by?.name || null,
    updatedByName: contractor_updated_by?.name || null,
  };
};

/**
 * POST /contractor/create
 * Creates a contractor. name + contact are required, email is optional.
 */
const createContractor = async (req, res) => {
  try {
    const name = clean(req.body.name);
    const contact = clean(req.body.contact);
    const email = clean(req.body.email)?.toLowerCase() || null;
    const performedBy = req.user?.id;

    if (!name || !contact) {
      return fail(res, 400, "Contractor name and contact number are required.");
    }
    if (!CONTACT_REGEX.test(contact)) {
      return fail(res, 400, "Contact number must be 10 digits without spaces.");
    }
    if (email && !EMAIL_REGEX.test(email)) {
      return fail(res, 400, "Invalid email format.");
    }

    const contractor = await prisma.contractor.create({
      data: { name, contact, email, created_by: performedBy },
      select: CONTRACTOR_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "Contractor created successfully",
      data: shape(contractor),
    });
  } catch (error) {
    if (error.code === "P2002") return fail(res, 409, duplicateMessage(error));
    return serverError(res, "Error creating contractor", error);
  }
};

/**
 * GET /contractor/show
 * Paginated list. Optional ?search= matches name, contact or email.
 */
const getContractors = async (req, res) => {
  try {
    const search = clean(req.query.search);
    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);

    const where = search
      ? {
          OR: [
            { name: { contains: search } },
            { contact: { contains: search } },
            { email: { contains: search } },
          ],
        }
      : {};

    const [totalCount, contractors] = await Promise.all([
      prisma.contractor.count({ where }),
      prisma.contractor.findMany({
        where,
        skip: (pageNumber - 1) * pageSize,
        take: pageSize,
        orderBy: [{ created_at: "desc" }, { id: "desc" }],
        select: CONTRACTOR_SELECT,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Contractors fetched successfully",
      data: contractors.map(shape),
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching contractors", error);
  }
};

/**
 * GET /contractor/:id
 */
const getContractorById = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Contractor id is required.");

    const contractor = await prisma.contractor.findUnique({
      where: { id },
      select: CONTRACTOR_SELECT,
    });

    if (!contractor) return fail(res, 404, "Contractor not found.");

    return res.status(200).json({
      success: true,
      message: "Contractor fetched successfully",
      data: shape(contractor),
    });
  } catch (error) {
    return serverError(res, "Error fetching contractor", error);
  }
};

/**
 * PUT /contractor/:id
 * Partial update - only the fields present in the body are changed.
 * Send email as "" or null to clear it.
 */
const updateContractor = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Contractor id is required.");

    const data = {};

    if (req.body.name !== undefined) {
      const name = clean(req.body.name);
      if (!name) return fail(res, 400, "Contractor name cannot be empty.");
      data.name = name;
    }

    if (req.body.contact !== undefined) {
      const contact = clean(req.body.contact);
      if (!contact) return fail(res, 400, "Contact number cannot be empty.");
      if (!CONTACT_REGEX.test(contact)) {
        return fail(
          res,
          400,
          "Contact number must be 10 digits without spaces.",
        );
      }
      data.contact = contact;
    }

    if (req.body.email !== undefined) {
      const email = clean(req.body.email)?.toLowerCase() || null;
      if (email && !EMAIL_REGEX.test(email)) {
        return fail(res, 400, "Invalid email format.");
      }
      data.email = email;
    }

    if (!Object.keys(data).length) {
      return fail(res, 400, "No fields to update.");
    }

    data.updated_by = req.user?.id;

    const contractor = await prisma.contractor.update({
      where: { id },
      data,
      select: CONTRACTOR_SELECT,
    });

    return res.status(200).json({
      success: true,
      message: "Contractor updated successfully",
      data: shape(contractor),
    });
  } catch (error) {
    if (error.code === "P2002") return fail(res, 409, duplicateMessage(error));
    if (error.code === "P2025") return fail(res, 404, "Contractor not found.");
    return serverError(res, "Error updating contractor", error);
  }
};

/**
 * DELETE /contractor/:id
 */
const deleteContractor = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Contractor id is required.");

    await prisma.contractor.delete({ where: { id } });

    return res.status(200).json({
      success: true,
      message: "Contractor deleted successfully",
    });
  } catch (error) {
    if (error.code === "P2025") return fail(res, 404, "Contractor not found.");
    if (error.code === "P2003") {
      return fail(
        res,
        409,
        "Contractor is linked to other records and cannot be deleted.",
      );
    }
    return serverError(res, "Error deleting contractor", error);
  }
};

module.exports = {
  createContractor,
  getContractors,
  getContractorById,
  updateContractor,
  deleteContractor,
};
