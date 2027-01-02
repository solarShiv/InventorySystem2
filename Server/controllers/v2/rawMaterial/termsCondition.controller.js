const prisma = require("../../../config/prismaClient");

const MAX_LIMIT = 100;

const toPositiveInt = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const clean = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const termsSelect = {
  id: true,
  heading: true,
  terms: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  TermsCreatedBy: { select: { id: true, name: true } },
  TermsUpdatedBy: { select: { id: true, name: true } },
};

const formatTerms = ({ TermsCreatedBy, TermsUpdatedBy, ...rest }) => ({
  ...rest,
  createdBy: TermsCreatedBy,
  updatedBy: TermsUpdatedBy,
});

const sendError = (res, label, error) => {
  console.error(`${label}:`, error);
  return res.status(500).json({
    success: false,
    message: "Internal Server Error",
  });
};

// Same shape the Excel import stores: [{ termHeading, term }].
// Returns null when the list is empty or any row has no term text.
const normalizeTerms = (terms) => {
  if (!Array.isArray(terms) || !terms.length) return null;

  const normalized = terms.map((row) => ({
    termHeading: clean(row?.termHeading) ?? "",
    term: clean(row?.term),
  }));

  return normalized.every((row) => row.term) ? normalized : null;
};

const findByHeading = (heading, excludeId) =>
  prisma.terms_Conditions.findFirst({
    where: { heading, ...(excludeId && { id: { not: excludeId } }) },
    select: { id: true },
  });

const createTermsCondition = async (req, res) => {
  try {
    const heading = clean(req.body?.heading);
    const terms = normalizeTerms(req.body?.terms);

    if (!heading) {
      return res.status(400).json({
        success: false,
        message: "Heading is required",
      });
    }

    if (!terms) {
      return res.status(400).json({
        success: false,
        message: "Terms must be a non-empty list and every row needs a term",
      });
    }

    if (await findByHeading(heading)) {
      return res.status(409).json({
        success: false,
        message: `Terms & Conditions with heading "${heading}" already exists`,
      });
    }

    const data = await prisma.terms_Conditions.create({
      data: { heading, terms, createdBy: req.user.id },
      select: termsSelect,
    });

    return res.status(201).json({
      success: true,
      message: "Terms & Conditions created successfully",
      data: formatTerms(data),
    });
  } catch (error) {
    return sendError(res, "Create Terms & Conditions Error", error);
  }
};

// Query: page, limit, search (heading), isActive (true | false)
const getTermsConditionList = async (req, res) => {
  try {
    const search = clean(req.query.search);
    const isActive = clean(req.query.isActive);

    if (isActive && !["true", "false"].includes(isActive)) {
      return res.status(400).json({
        success: false,
        message: "isActive must be true or false",
      });
    }

    const page = toPositiveInt(req.query.page, 1);
    const limit = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);

    const where = {};
    if (search) where.heading = { contains: search };
    if (isActive) where.isActive = isActive === "true";

    const [total, list] = await Promise.all([
      prisma.terms_Conditions.count({ where }),
      prisma.terms_Conditions.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: termsSelect,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Terms & Conditions fetched successfully",
      data: list.map(formatTerms),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    return sendError(res, "Get Terms & Conditions List Error", error);
  }
};

const getTermsConditionById = async (req, res) => {
  try {
    const data = await prisma.terms_Conditions.findUnique({
      where: { id: req.params.id },
      select: termsSelect,
    });

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Terms & Conditions not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Terms & Conditions fetched successfully",
      data: formatTerms(data),
    });
  } catch (error) {
    return sendError(res, "Get Terms & Conditions Error", error);
  }
};

// Partial update: send any of heading, terms, isActive.
// `terms` replaces the whole list.
const updateTermsCondition = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body ?? {};
    const data = {};

    if (body.heading !== undefined) {
      data.heading = clean(body.heading);
      if (!data.heading) {
        return res.status(400).json({
          success: false,
          message: "Heading cannot be empty",
        });
      }
    }

    if (body.terms !== undefined) {
      data.terms = normalizeTerms(body.terms);
      if (!data.terms) {
        return res.status(400).json({
          success: false,
          message: "Terms must be a non-empty list and every row needs a term",
        });
      }
    }

    if (body.isActive !== undefined) {
      if (typeof body.isActive !== "boolean") {
        return res.status(400).json({
          success: false,
          message: "isActive must be true or false",
        });
      }
      data.isActive = body.isActive;
    }

    if (!Object.keys(data).length) {
      return res.status(400).json({
        success: false,
        message: "Nothing to update. Send heading, terms or isActive",
      });
    }

    const existing = await prisma.terms_Conditions.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Terms & Conditions not found",
      });
    }

    if (data.heading && (await findByHeading(data.heading, id))) {
      return res.status(409).json({
        success: false,
        message: `Terms & Conditions with heading "${data.heading}" already exists`,
      });
    }

    const updated = await prisma.terms_Conditions.update({
      where: { id },
      data: { ...data, updatedBy: req.user.id },
      select: termsSelect,
    });

    return res.status(200).json({
      success: true,
      message: "Terms & Conditions updated successfully",
      data: formatTerms(updated),
    });
  } catch (error) {
    return sendError(res, "Update Terms & Conditions Error", error);
  }
};

module.exports = {
  createTermsCondition,
  getTermsConditionList,
  getTermsConditionById,
  updateTermsCondition,
};
