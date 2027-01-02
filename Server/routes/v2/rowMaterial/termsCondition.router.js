const router = require("express").Router();
const termsConditionController = require("../../../controllers/v2/rawMaterial/termsCondition.controller");
const {
  tokenVerification,
} = require("../../../middlewares/rawMaterialMiddlewares/tokenVerification");

const auth = tokenVerification(["Purchase", "Admin"]);

router.post("/", auth, termsConditionController.createTermsCondition);
router.get("/", auth, termsConditionController.getTermsConditionList);
router.get("/:id", auth, termsConditionController.getTermsConditionById);
router.put("/:id", auth, termsConditionController.updateTermsCondition);

module.exports = router;
