const router = require("express").Router();
const {
  tokenVerification,
} = require("../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  createTableConfiguration,
  getTableConfigurations,
  createPvModule,
  getPvModules,
  createMegaProject,
  createStructureItems,
  createMountingStructureItems,
  createCommonItems,
  getMegaProjects,
  getMegaProjectById,
} = require("../../controllers/v2/megaProject/megaProject.controller");

const READ_ROLES = ["Admin", "Purchase", "Store", "Production"];
const WRITE_ROLES = ["Admin", "Purchase", "Production"];

router.post(
  "/table-configuration/create",
  tokenVerification(WRITE_ROLES),
  createTableConfiguration,
);

router.get(
  "/table-configuration/show",
  tokenVerification(READ_ROLES),
  getTableConfigurations,
);

router.post("/pv-module/create", tokenVerification(WRITE_ROLES), createPvModule);

router.get("/pv-module/show", tokenVerification(READ_ROLES), getPvModules);

router.post("/create", tokenVerification(WRITE_ROLES), createMegaProject);

router.post(
  "/structure-item/create",
  tokenVerification(WRITE_ROLES),
  createStructureItems,
);

router.post(
  "/mounting-structure-item/create",
  tokenVerification(WRITE_ROLES),
  createMountingStructureItems,
);

router.post(
  "/common-item/create",
  tokenVerification(WRITE_ROLES),
  createCommonItems,
);

router.get("/show", tokenVerification(READ_ROLES), getMegaProjects);

// Keep last: "/:id" would otherwise match the single-segment routes above.
router.get("/:id", tokenVerification(READ_ROLES), getMegaProjectById);

module.exports = router;
