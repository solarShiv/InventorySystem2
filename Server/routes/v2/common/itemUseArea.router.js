const router = require("express").Router();
const {
  tokenVerification,
} = require("../../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  createItemUseArea,
  getItemUseAreas,
} = require("../../../controllers/v2/common/itemUseArea.controller");
const READ_ROLES = ["Admin", "Purchase", "Store", "Production"];
const WRITE_ROLES = ["Admin", "Store", "Production"];
router.post("/create", tokenVerification(WRITE_ROLES), createItemUseArea);
router.get("/show", tokenVerification(READ_ROLES), getItemUseAreas);
module.exports = router;