const prisma = require("../../../config/prismaClient");

/** Length of the `name` column (VARCHAR(191)). */
const MAX_NAME_LENGTH = 191;

const clean = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

const serverError = (res, label, error) => {
  console.error(`❌ ${label}:`, error);
  return fail(res, 500, "Internal Server Error");
};

const USE_AREA_SELECT = {
  id: true,
  name: true,
  created_at: true,
  updated_at: true,
  use_area_created_by: { select: { id: true, name: true } },
};

/** Returns the creator as `created_by: { id, name }`. */
const shape = ({ use_area_created_by, ...useArea }) => ({
  ...useArea,
  created_by: use_area_created_by,
});

/**
 * POST /v2/common/item-use-area/create
 * Body: { name }  — unique, case-insensitive (MySQL collation).
 */
const createItemUseArea = async (req, res) => {
  try {
    const name = clean(req.body?.name);
    if (!name) return fail(res, 400, "Use area name is required.");
    if (name.length > MAX_NAME_LENGTH) {
      return fail(
        res,
        400,
        `Use area name cannot be longer than ${MAX_NAME_LENGTH} characters.`,
      );
    }

    const duplicate = await prisma.item_use_area.findUnique({
      where: { name },
      select: { name: true },
    });
    if (duplicate) {
      return fail(res, 409, `Use area '${duplicate.name}' already exists.`);
    }

    const useArea = await prisma.item_use_area.create({
      data: { name, created_by: req.user.id },
      select: USE_AREA_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "Use area created successfully",
      data: shape(useArea),
    });
  } catch (error) {
    // Lost the race against a concurrent create.
    if (error.code === "P2002") {
      return fail(res, 409, "Use area already exists.");
    }
    return serverError(res, "Error creating use area", error);
  }
};

/**
 * GET /v2/common/item-use-area/show
 * Query (optional): search (contains). Returns every match, sorted by name.
 */
const getItemUseAreas = async (req, res) => {
  try {
    const search = clean(req.query.search);

    const useAreas = await prisma.item_use_area.findMany({
      where: search ? { name: { contains: search } } : {},
      orderBy: { name: "asc" },
      select: USE_AREA_SELECT,
    });

    return res.status(200).json({
      success: true,
      message: "Use areas fetched successfully",
      data: useAreas.map(shape),
    });
  } catch (error) {
    return serverError(res, "Error fetching use areas", error);
  }
};

module.exports = { createItemUseArea, getItemUseAreas };
