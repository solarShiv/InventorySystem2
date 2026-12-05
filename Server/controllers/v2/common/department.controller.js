const prisma = require("../../../config/prismaClient");

const MAX_LIMIT = 100;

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

const DEPARTMENT_SELECT = {
  id: true,
  name: true,
  createdAt: true,
  _count: { select: { users: true } },
};

/** Flattens Prisma's _count into a plain usersCount. */
const shape = ({ _count, ...department }) => ({
  ...department,
  usersCount: _count?.users ?? 0,
});

/**
 * name is @unique, so the DB is the real guard (P2002). This pre-check only
 * exists to return a readable message instead of a constraint error.
 * MySQL's default collation is case-insensitive, so "Sales" and "sales" collide.
 */
const findDuplicateName = async (name, excludeId) => {
  return prisma.department.findFirst({
    where: {
      name,
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true, name: true },
  });
};

/**
 * POST /v2/common/department/create
 * Body: { name }
 */
const createDepartment = async (req, res) => {
  try {
    const name = clean(req.body.name);
    if (!name) return fail(res, 400, "Department name is required.");

    const duplicate = await findDuplicateName(name);
    if (duplicate) {
      return fail(res, 409, `Department '${duplicate.name}' already exists.`);
    }

    const department = await prisma.department.create({
      data: { name },
      select: DEPARTMENT_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "Department created successfully",
      data: shape(department),
    });
  } catch (error) {
    // Lost the race against a concurrent create.
    if (error.code === "P2002") {
      return fail(res, 409, "Department already exists.");
    }
    return serverError(res, "Error creating department", error);
  }
};

/**
 * GET /v2/common/department/show
 * Query (all optional): search (contains), page, limit (max 100),
 *                       sortOrder = asc | desc (by name, default asc)
 */
const getDepartments = async (req, res) => {
  try {
    const search = clean(req.query.search);
    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);
    const sortOrder =
      String(req.query.sortOrder).toLowerCase() === "desc" ? "desc" : "asc";

    const where = search ? { name: { contains: search } } : {};

    const [totalCount, departments] = await Promise.all([
      prisma.department.count({ where }),
      prisma.department.findMany({
        where,
        skip: (pageNumber - 1) * pageSize,
        take: pageSize,
        orderBy: [{ name: sortOrder }, { id: "asc" }],
        select: DEPARTMENT_SELECT,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Departments fetched successfully",
      data: departments.map(shape),
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching departments", error);
  }
};

/**
 * GET /v2/common/department/:id
 */
const getDepartmentById = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Department id is required.");

    const department = await prisma.department.findUnique({
      where: { id },
      select: DEPARTMENT_SELECT,
    });

    if (!department) return fail(res, 404, "Department not found.");

    return res.status(200).json({
      success: true,
      message: "Department fetched successfully",
      data: shape(department),
    });
  } catch (error) {
    return serverError(res, "Error fetching department", error);
  }
};

/**
 * PUT /v2/common/department/:id
 * Body: { name }  — the only editable field.
 */
const updateDepartment = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Department id is required.");

    if (req.body.name === undefined) {
      return fail(res, 400, "Nothing to update: send a name.");
    }

    const name = clean(req.body.name);
    if (!name) return fail(res, 400, "Department name cannot be empty.");

    const existing = await prisma.department.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) return fail(res, 404, "Department not found.");

    const duplicate = await findDuplicateName(name, id);
    if (duplicate) {
      return fail(res, 409, `Department '${duplicate.name}' already exists.`);
    }

    const department = await prisma.department.update({
      where: { id },
      data: { name },
      select: DEPARTMENT_SELECT,
    });

    return res.status(200).json({
      success: true,
      message: "Department updated successfully",
      data: shape(department),
    });
  } catch (error) {
    if (error.code === "P2025") return fail(res, 404, "Department not found.");
    if (error.code === "P2002") {
      return fail(res, 409, "Department already exists.");
    }
    return serverError(res, "Error updating department", error);
  }
};

/**
 * DELETE /v2/common/department/:id
 *
 * Refused while users are still attached. User.department_id is ON DELETE SET
 * NULL, so the database would let the delete through and quietly blank those
 * users' department instead of refusing — hence the explicit check.
 */
const deleteDepartment = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Department id is required.");

    const existing = await prisma.department.findUnique({
      where: { id },
      select: { id: true, name: true, _count: { select: { users: true } } },
    });
    if (!existing) return fail(res, 404, "Department not found.");

    if (existing._count.users > 0) {
      return fail(
        res,
        409,
        `Cannot delete '${existing.name}': ${existing._count.users} user(s) are still assigned to it.`,
      );
    }

    await prisma.department.delete({ where: { id } });

    return res.status(200).json({
      success: true,
      message: "Department deleted successfully",
    });
  } catch (error) {
    if (error.code === "P2025") return fail(res, 404, "Department not found.");
    if (error.code === "P2003") {
      return fail(
        res,
        409,
        "Department is linked to other records and cannot be deleted.",
      );
    }
    return serverError(res, "Error deleting department", error);
  }
};

module.exports = {
  createDepartment,
  getDepartments,
  getDepartmentById,
  updateDepartment,
  deleteDepartment,
};
