const router = require("express").Router();
const {
  tokenVerification,
} = require("../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  createContractor,
  getContractors,
  getContractorById,
  updateContractor,
  deleteContractor,
} = require("../../controllers/v2/contractor/contractor.controller");

router.post(
  "/create",
  tokenVerification(["Admin", "Purchase"]),
  createContractor,
);

router.get(
  "/show",
  tokenVerification(["Admin", "Purchase", "Store", "Production"]),
  getContractors,
);

router.get(
  "/:id",
  tokenVerification(["Admin", "Purchase", "Store", "Production"]),
  getContractorById,
);

router.put("/:id", tokenVerification(["Admin", "Purchase"]), updateContractor);

router.delete("/:id", tokenVerification(["Admin"]), deleteContractor);

module.exports = router;
