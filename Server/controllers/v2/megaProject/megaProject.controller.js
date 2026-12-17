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
  console.error(`${label}:`, error);
  return res.status(500).json({
    success: false,
    message: error.message || "Internal Server Error",
  });
};

// ------------------------------------------
// TABLE CONFIGURATION LIST (prisma model: table_configuration_list)
// ------------------------------------------

const TABLE_CONFIGURATION_SELECT = {
  id: true,
  name: true,
  created_by: true,
  updated_by: true,
  created_at: true,
  updated_at: true,
};

/**
 * POST /v2/mega-project/table-configuration/create
 * Body: { name }
 *
 * name is @unique, so the DB is the real guard (P2002). The pre-check only
 * returns a readable message. MySQL's default collation is case-insensitive,
 * so "Fixed Tilt" and "fixed tilt" collide.
 */
const createTableConfiguration = async (req, res) => {
  try {
    const name = clean(req.body.name);
    if (!name) return fail(res, 400, "Table configuration name is required.");

    const duplicate = await prisma.table_configuration_list.findFirst({
      where: { name },
      select: { name: true },
    });
    if (duplicate) {
      return fail(
        res,
        409,
        `Table configuration '${duplicate.name}' already exists.`,
      );
    }

    const tableConfiguration = await prisma.table_configuration_list.create({
      data: {
        name,
        created_by: req.user.id,
      },
      select: TABLE_CONFIGURATION_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "Table configuration created successfully",
      data: tableConfiguration,
    });
  } catch (error) {
    // Lost the race against a concurrent create.
    if (error.code === "P2002") {
      return fail(res, 409, "Table configuration already exists.");
    }
    return serverError(res, "Error creating table configuration", error);
  }
};

/**
 * GET /v2/mega-project/table-configuration/show
 * Query (all optional): search (contains), page, limit (max 100),
 *                       sortOrder = asc | desc (by name, default asc)
 */
const getTableConfigurations = async (req, res) => {
  try {
    const search = clean(req.query.search);
    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);
    const sortOrder =
      String(req.query.sortOrder).toLowerCase() === "desc" ? "desc" : "asc";

    const where = search ? { name: { contains: search } } : {};

    const [totalCount, tableConfigurations] = await Promise.all([
      prisma.table_configuration_list.count({ where }),
      prisma.table_configuration_list.findMany({
        where,
        skip: (pageNumber - 1) * pageSize,
        take: pageSize,
        orderBy: [{ name: sortOrder }, { id: "asc" }],
        select: TABLE_CONFIGURATION_SELECT,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Table configurations fetched successfully",
      data: tableConfigurations,
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching table configurations", error);
  }
};

// ------------------------------------------
// PV MODULE (prisma model: pv_module)
// ------------------------------------------

const PV_MODULE_SELECT = {
  id: true,
  name: true,
  category: true,
  watt: true,
  created_by: true,
  updated_by: true,
  created_at: true,
  updated_at: true,
};

// watt is stored as a string; accept a number too and normalise it.
const cleanWatt = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? String(value)
    : clean(value);

/**
 * POST /v2/mega-project/pv-module/create
 * Body: { name, category, watt }
 *
 * (name, category, watt) together are @@unique, so the DB is the real guard
 * (P2002). The pre-check only returns a readable message.
 */
const createPvModule = async (req, res) => {
  try {
    const name = clean(req.body.name);
    const category = clean(req.body.category);
    const watt = cleanWatt(req.body.watt);

    if (!name) return fail(res, 400, "PV module name is required.");
    if (!category) return fail(res, 400, "PV module category is required.");
    if (!watt) return fail(res, 400, "PV module watt is required.");

    const duplicate = await prisma.pv_module.findFirst({
      where: { name, category, watt },
      select: { id: true },
    });
    if (duplicate) {
      return fail(
        res,
        409,
        `PV module '${name}' (${category}, ${watt}) already exists.`,
      );
    }

    const pvModule = await prisma.pv_module.create({
      data: {
        name,
        category,
        watt,
        created_by: req.user.id,
      },
      select: PV_MODULE_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "PV module created successfully",
      data: pvModule,
    });
  } catch (error) {
    // Lost the race against a concurrent create.
    if (error.code === "P2002") {
      return fail(res, 409, "PV module already exists.");
    }
    return serverError(res, "Error creating PV module", error);
  }
};

/**
 * GET /v2/mega-project/pv-module/show
 * Query (all optional): search (contains, on name), category (exact),
 *                       watt (exact), page, limit (max 100),
 *                       sortOrder = asc | desc (by name, default asc)
 */
const getPvModules = async (req, res) => {
  try {
    const search = clean(req.query.search);
    const category = clean(req.query.category);
    const watt = clean(req.query.watt);
    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);
    const sortOrder =
      String(req.query.sortOrder).toLowerCase() === "desc" ? "desc" : "asc";

    const where = {
      ...(search ? { name: { contains: search } } : {}),
      ...(category ? { category } : {}),
      ...(watt ? { watt } : {}),
    };

    const [totalCount, pvModules] = await Promise.all([
      prisma.pv_module.count({ where }),
      prisma.pv_module.findMany({
        where,
        skip: (pageNumber - 1) * pageSize,
        take: pageSize,
        orderBy: [{ name: sortOrder }, { category: "asc" }, { id: "asc" }],
        select: PV_MODULE_SELECT,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: "PV modules fetched successfully",
      data: pvModules,
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching PV modules", error);
  }
};

// ------------------------------------------
// MEGA PROJECT (prisma model: mega_project)
// ------------------------------------------

const MEGA_PROJECT_SELECT = {
  id: true,
  name: true,
  capacity: true,
  client: true,
  consultant: true,
  epc: true,
  plant_capacity_ac: true,
  plant_capacity_dc: true,
  pv_module_datasheet: true,
  site_location: true,
  table_configuration: true,
  table_plate: true,
  tilt_angle: true,
  module_in_plant: true,
  weight_per_mw_peak: true,
  weight_for_complete_plant: true,
  created_by: true,
  updated_by: true,
  created_at: true,
  updated_at: true,
};

// Required string columns, with the label used in validation messages.
const MEGA_PROJECT_REQUIRED_FIELDS = {
  name: "Project name",
  capacity: "Capacity",
  client: "Client",
  consultant: "Consultant",
  epc: "EPC",
  plant_capacity_ac: "Plant capacity (AC)",
  plant_capacity_dc: "Plant capacity (DC)",
  pv_module_datasheet: "PV module datasheet",
  site_location: "Site location",
  tilt_angle: "Tilt angle",
  module_in_plant: "Modules in plant",
  weight_per_mw_peak: "Weight per MWp",
  weight_for_complete_plant: "Weight for complete plant",
};

// Numbers are accepted for string columns (e.g. capacity: 50) and stored as text.
const cleanText = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : clean(value);

// Json columns: accept an object/array, or a JSON string from multipart forms.
const parseJson = (value) => {
  if (typeof value === "string") {
    if (!value.trim()) return undefined;
    try {
      return JSON.parse(value);
    } catch {
      return null; // marks invalid JSON
    }
  }
  return value;
};

const isEmptyJson = (value) =>
  value === undefined ||
  (Array.isArray(value) && value.length === 0) ||
  (value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0);

/**
 * POST /v2/mega-project/create
 * Body: {
 *   name, capacity, client, consultant, epc,
 *   plant_capacity_ac, plant_capacity_dc, pv_module_datasheet,
 *   site_location, tilt_angle, module_in_plant,
 *   weight_per_mw_peak, weight_for_complete_plant,  -- all required
 *   table_configuration,                    -- required, JSON (array/object)
 *   table_plate                             -- optional, JSON
 * }
 */
const createMegaProject = async (req, res) => {
  try {
    const data = {};

    for (const [field, label] of Object.entries(MEGA_PROJECT_REQUIRED_FIELDS)) {
      const value = cleanText(req.body[field]);
      if (!value) return fail(res, 400, `${label} is required.`);
      data[field] = value;
    }

    const tableConfiguration = parseJson(req.body.table_configuration);
    if (tableConfiguration === null) {
      return fail(res, 400, "Table configuration must be valid JSON.");
    }
    if (isEmptyJson(tableConfiguration) || typeof tableConfiguration !== "object") {
      return fail(res, 400, "Table configuration is required.");
    }
    data.table_configuration = tableConfiguration;

    const tablePlate = parseJson(req.body.table_plate);
    if (tablePlate === null) {
      return fail(res, 400, "Table plate must be valid JSON.");
    }
    if (!isEmptyJson(tablePlate)) data.table_plate = tablePlate;

    const megaProject = await prisma.mega_project.create({
      data: {
        ...data,
        created_by: req.user.id,
      },
      select: MEGA_PROJECT_SELECT,
    });

    return res.status(201).json({
      success: true,
      message: "Mega project created successfully",
      data: megaProject,
    });
  } catch (error) {
    return serverError(res, "Error creating mega project", error);
  }
};

// ------------------------------------------
// MEGA PROJECT STRUCTURE ITEMS (prisma model: m_p_structure_item)
// ------------------------------------------

const MAX_STRUCTURE_ITEMS = 500;

const STRUCTURE_ITEM_SELECT = {
  id: true,
  item_Id: true,
  sectinal_details: true,
  quantity: true,
  grade_of_steel: true,
  material: true,
  material_thikness: true,
  length: true,
  unit_weight: true,
  component_weight: true,
  total_weight: true,
  total_weight_with_gal: true,
  total_quantity: true,
  total_weight_of_table: true,
  item_type: true,
  table_config_name: true,
  mega_project_id: true,
  created_by: true,
  updated_by: true,
  created_at: true,
  updated_at: true,
};

// Item specs: which fields each item table requires, which are optional text,
// and which are whole numbers. Shared by the bulk insert handlers below.
const STRUCTURE_ITEM_SPEC = {
  label: "structure item",
  model: "m_p_structure_item",
  select: STRUCTURE_ITEM_SELECT,
  required: {
    item_Id: "Item id",
    material: "Material",
    item_type: "Item type",
  },
  optional: [
    "sectinal_details",
    "grade_of_steel",
    "material_thikness",
    "length",
    "unit_weight",
    "component_weight",
    "total_weight",
    "total_weight_with_gal",
    "total_quantity",
    "total_weight_of_table",
  ],
  ints: { quantity: { label: "Quantity", required: true } },
};

const MOUNTING_STRUCTURE_ITEM_SPEC = {
  label: "mounting structure item",
  model: "m_p_mounting_structure_item",
  select: {
    id: true,
    connection_description: true,
    item_id: true,
    item_length: true,
    material_desc: true,
    no_of_set_table: true,
    quantity: true,
    table_config_name: true,
    mega_project_id: true,
    created_by: true,
    updated_by: true,
    created_at: true,
    updated_at: true,
  },
  required: {
    connection_description: "Connection description",
    item_id: "Item id",
  },
  optional: ["item_length", "material_desc"],
  ints: {
    quantity: { label: "Quantity", required: true },
    no_of_set_table: { label: "No. of sets per table", required: false },
  },
};

const COMMON_ITEM_SPEC = {
  label: "common item",
  model: "m_p_common_item",
  tableConfig: false, // common items belong to the whole project
  select: {
    id: true,
    item_id: true,
    specification: true,
    unit: true,
    quantity: true,
    remark: true,
    mega_project_id: true,
    created_by: true,
    updated_by: true,
    created_at: true,
    updated_at: true,
  },
  required: {
    item_id: "Item id",
    unit: "Unit",
    quantity: "Quantity", // stored as text in this table
    remark: "Remark",
  },
  optional: ["specification"],
  ints: {},
};

const isBlank = (value) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && !value.trim());

/**
 * Validates one item against a spec and returns { data } or { error }.
 * position is 1-based, for error messages.
 */
const buildItem = (item, position, spec) => {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { error: `Item ${position} must be an object.` };
  }

  const data = {};

  for (const [field, label] of Object.entries(spec.required)) {
    const value = cleanText(item[field]);
    if (!value) return { error: `Item ${position}: ${label} is required.` };
    data[field] = value;
  }

  for (const [field, { label, required }] of Object.entries(spec.ints)) {
    if (isBlank(item[field])) {
      if (required) {
        return { error: `Item ${position}: ${label} is required.` };
      }
      continue;
    }
    const n = Number(item[field]);
    if (!Number.isInteger(n) || n < 0) {
      return {
        error: `Item ${position}: ${label} must be a whole number of 0 or more.`,
      };
    }
    data[field] = n;
  }

  for (const field of spec.optional) {
    const value = cleanText(item[field]);
    if (value) data[field] = value;
  }

  return { data };
};

/**
 * Builds a bulk insert handler for one item table.
 * Body: {
 *   mega_project_id,     -- required, must exist
 *   table_config_name,   -- required, e.g. "2PX28 BOM"
 *   items: [ {...} ]     -- required, 1..500 items (a single object is also accepted)
 * }
 * All items are inserted in one transaction: either every item is saved or none.
 */
const createItemsHandler = (spec) => async (req, res) => {
  try {
    const megaProjectId = clean(req.body.mega_project_id);
    if (!megaProjectId) return fail(res, 400, "Mega project id is required.");

    const usesTableConfig = spec.tableConfig !== false;
    const tableConfigName = clean(req.body.table_config_name);
    if (usesTableConfig && !tableConfigName) {
      return fail(res, 400, "Table configuration name is required.");
    }

    let items = parseJson(req.body.items);
    if (items === null) return fail(res, 400, "Items must be valid JSON.");
    if (items && !Array.isArray(items)) items = [items];
    if (!items || items.length === 0) {
      return fail(res, 400, "At least one item is required.");
    }
    if (items.length > MAX_STRUCTURE_ITEMS) {
      return fail(
        res,
        400,
        `Too many items: send at most ${MAX_STRUCTURE_ITEMS} per request.`,
      );
    }

    const rows = [];
    for (let i = 0; i < items.length; i++) {
      const { data, error } = buildItem(items[i], i + 1, spec);
      if (error) return fail(res, 400, error);
      rows.push({
        ...data,
        ...(usesTableConfig ? { table_config_name: tableConfigName } : {}),
        mega_project_id: megaProjectId,
        created_by: req.user.id,
      });
    }

    const megaProject = await prisma.mega_project.findUnique({
      where: { id: megaProjectId },
      select: { id: true },
    });
    if (!megaProject) return fail(res, 404, "Mega project not found.");

    const created = await prisma.$transaction(
      rows.map((data) =>
        prisma[spec.model].create({ data, select: spec.select }),
      ),
    );

    return res.status(201).json({
      success: true,
      message: `${created.length} ${spec.label}(s) created successfully`,
      data: created,
    });
  } catch (error) {
    // Project deleted between the check and the insert.
    if (error.code === "P2003") {
      return fail(res, 404, "Mega project not found.");
    }
    return serverError(res, `Error creating ${spec.label}s`, error);
  }
};

/**
 * POST /v2/mega-project/structure-item/create
 * Item fields: item_Id, quantity, material, item_type (required);
 *   sectinal_details, grade_of_steel, material_thikness, length, unit_weight,
 *   component_weight, total_weight, total_weight_with_gal, total_quantity,
 *   total_weight_of_table (optional)
 */
const createStructureItems = createItemsHandler(STRUCTURE_ITEM_SPEC);

/**
 * POST /v2/mega-project/mounting-structure-item/create
 * Item fields: connection_description, item_id, quantity (required);
 *   item_length, material_desc, no_of_set_table (optional)
 */
const createMountingStructureItems = createItemsHandler(
  MOUNTING_STRUCTURE_ITEM_SPEC,
);

/**
 * POST /v2/mega-project/common-item/create
 * Body: { mega_project_id, items: [...] }  -- no table_config_name
 * Item fields: item_id, unit, quantity, remark (required); specification (optional)
 */
const createCommonItems = createItemsHandler(COMMON_ITEM_SPEC);

// ------------------------------------------
// SHOW MEGA PROJECTS
// ------------------------------------------

/**
 * GET /v2/mega-project/show
 * Query (all optional): search (contains, on name / client / site_location),
 *                       page, limit (max 100),
 *                       sortOrder = asc | desc (by created_at, default desc)
 *
 * Lists projects with all their structure, mounting structure and common
 * items, plus item counts.
 */
const getMegaProjects = async (req, res) => {
  try {
    const search = clean(req.query.search);
    const pageNumber = toPositiveInt(req.query.page, 1);
    const pageSize = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);
    const sortOrder =
      String(req.query.sortOrder).toLowerCase() === "asc" ? "asc" : "desc";
    const itemOrder = [{ table_config_name: "asc" }, { created_at: "asc" }];

    const where = search
      ? {
          OR: [
            { name: { contains: search } },
            { client: { contains: search } },
            { site_location: { contains: search } },
          ],
        }
      : {};

    const [totalCount, projects] = await Promise.all([
      prisma.mega_project.count({ where }),
      prisma.mega_project.findMany({
        where,
        skip: (pageNumber - 1) * pageSize,
        take: pageSize,
        orderBy: [{ created_at: sortOrder }, { id: "asc" }],
        select: {
          ...MEGA_PROJECT_SELECT,
          m_p_structure_items: {
            select: STRUCTURE_ITEM_SPEC.select,
            orderBy: itemOrder,
          },
          m_p_mounting_structure_items: {
            select: MOUNTING_STRUCTURE_ITEM_SPEC.select,
            orderBy: itemOrder,
          },
        },
      }),
    ]);

    // m_p_common_item has no relation to mega_project, so fetch it separately
    // for the whole page in one query and group by project.
    const projectIds = projects.map((project) => project.id);
    const commonItems = projectIds.length
      ? await prisma.m_p_common_item.findMany({
          where: { mega_project_id: { in: projectIds } },
          select: COMMON_ITEM_SPEC.select,
          orderBy: { created_at: "asc" },
        })
      : [];
    const commonItemsById = new Map();
    for (const item of commonItems) {
      const list = commonItemsById.get(item.mega_project_id) || [];
      list.push(item);
      commonItemsById.set(item.mega_project_id, list);
    }

    const data = projects.map(
      ({
        m_p_structure_items: structureItems,
        m_p_mounting_structure_items: mountingStructureItems,
        ...project
      }) => {
        const common = commonItemsById.get(project.id) || [];
        return {
          ...project,
          item_counts: {
            structure_items: structureItems.length,
            mounting_structure_items: mountingStructureItems.length,
            common_items: common.length,
          },
          structure_items: structureItems,
          mounting_structure_items: mountingStructureItems,
          common_items: common,
        };
      },
    );

    return res.status(200).json({
      success: true,
      message: "Mega projects fetched successfully",
      data,
      pagination: {
        total: totalCount,
        page: pageNumber,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching mega projects", error);
  }
};

/**
 * GET /v2/mega-project/:id
 * One project with all its structure, mounting structure and common items.
 */
const getMegaProjectById = async (req, res) => {
  try {
    const id = clean(req.params.id);
    if (!id) return fail(res, 400, "Mega project id is required.");

    const itemOrder = [{ table_config_name: "asc" }, { created_at: "asc" }];

    const [project, commonItems] = await Promise.all([
      prisma.mega_project.findUnique({
        where: { id },
        select: {
          ...MEGA_PROJECT_SELECT,
          m_p_structure_items: {
            select: STRUCTURE_ITEM_SPEC.select,
            orderBy: itemOrder,
          },
          m_p_mounting_structure_items: {
            select: MOUNTING_STRUCTURE_ITEM_SPEC.select,
            orderBy: itemOrder,
          },
        },
      }),
      // No relation in the schema, so fetched by mega_project_id.
      prisma.m_p_common_item.findMany({
        where: { mega_project_id: id },
        select: COMMON_ITEM_SPEC.select,
        orderBy: { created_at: "asc" },
      }),
    ]);

    if (!project) return fail(res, 404, "Mega project not found.");

    const {
      m_p_structure_items: structureItems,
      m_p_mounting_structure_items: mountingStructureItems,
      ...details
    } = project;

    return res.status(200).json({
      success: true,
      message: "Mega project fetched successfully",
      data: {
        ...details,
        structure_items: structureItems,
        mounting_structure_items: mountingStructureItems,
        common_items: commonItems,
      },
    });
  } catch (error) {
    return serverError(res, "Error fetching mega project", error);
  }
};

module.exports = {
  getMegaProjects,
  getMegaProjectById,
  createTableConfiguration,
  getTableConfigurations,
  createPvModule,
  getPvModules,
  createMegaProject,
  createStructureItems,
  createMountingStructureItems,
  createCommonItems,
};
