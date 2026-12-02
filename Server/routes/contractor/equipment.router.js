const router = require("express").Router();
const {
  tokenVerification,
} = require("../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  createEquipment,
  getEquipments,
  getEquipmentById,
  updateEquipment,
  deleteEquipment,
} = require("../../controllers/v2/contractor/equipment.controller");

router.post("/create", tokenVerification(["Admin", "Purchase"]), createEquipment);

router.get(
  "/show",
  tokenVerification(["Admin", "Purchase", "Store", "Production"]),
  getEquipments,
);

router.get(
  "/:id",
  tokenVerification(["Admin", "Purchase", "Store", "Production"]),
  getEquipmentById,
);

router.put("/:id", tokenVerification(["Admin", "Purchase"]), updateEquipment);

router.delete("/:id", tokenVerification(["Admin"]), deleteEquipment);

module.exports = router;
