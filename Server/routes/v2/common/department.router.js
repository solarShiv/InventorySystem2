const router = require("express").Router();
const {
  tokenVerification,
} = require("../../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  createDepartment,
  getDepartments,
  getDepartmentById,
  updateDepartment,
  deleteDepartment,
} = require("../../../controllers/v2/common/department.controller");

const READ_ROLES = ["Admin", "Purchase", "Store", "Production"];
const WRITE_ROLES = ["Admin"];

router.post("/create", tokenVerification(WRITE_ROLES), createDepartment);

router.get("/show", tokenVerification(READ_ROLES), getDepartments);

router.get("/:id", tokenVerification(READ_ROLES), getDepartmentById);

router.put("/:id", tokenVerification(WRITE_ROLES), updateDepartment);

router.delete("/:id", tokenVerification(WRITE_ROLES), deleteDepartment);

module.exports = router;
