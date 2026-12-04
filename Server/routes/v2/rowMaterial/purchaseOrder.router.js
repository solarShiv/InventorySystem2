const router = require("express").Router();
const {
  tokenVerification,
} = require("../../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  getPOList,
  updatePurchaseOrder,
} = require("../../../controllers/v2/rawMaterial/purchaseOrder.controller");

router.get(
  "/purchase-orders/show",
  tokenVerification(["Purchase", "Admin"]),
  getPOList,
);

router.put(
  "/purchase-orders/:poId",
  tokenVerification(["Purchase"]),
  updatePurchaseOrder,
);

module.exports = router;
