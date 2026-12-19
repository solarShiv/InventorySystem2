const router = require("express").Router();
const {
  tokenVerification,
} = require("../../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  getPOList,
  updatePurchaseOrder,
  insertImportDetails,
  updateImportDetails,
  getImportDetailsByPO,
} = require("../../../controllers/v2/rawMaterial/purchaseOrder.controller");

router.get(
  "/purchase-orders/show",
  tokenVerification(["Purchase", "Admin"]),
  getPOList,
);

router.post(
  "/purchase-orders/import-details",
  tokenVerification(["Purchase"]),
  insertImportDetails,
);

router.put(
  "/purchase-orders/import-details/:importDetailId",
  tokenVerification(["Purchase"]),
  updateImportDetails,
);

router.get(
  "/purchase-orders/:poId/import-details",
  tokenVerification(["Purchase", "Admin"]),
  getImportDetailsByPO,
);

router.put(
  "/purchase-orders/:poId",
  tokenVerification(["Purchase"]),
  updatePurchaseOrder,
);

module.exports = router;
