const router = require("express").Router();
const {
  tokenVerification,
} = require("../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  createIssueRequest,
  getIssueRequests,
  getIssueRequestById,
  approveIssueRequest,
  rejectIssueRequest,
} = require("../../controllers/v2/contractor/directItemIssueApproval.controller");

// Storekeeper raises the request.
router.post("/create", tokenVerification(["Store"]), createIssueRequest);

// Everyone in the flow can read.
router.get(
  "/show",
  tokenVerification(["Store", "Purchase", "Admin"]),
  getIssueRequests,
);

router.get(
  "/:id",
  tokenVerification(["Store", "Purchase", "Admin"]),
  getIssueRequestById,
);

// Purchase / Admin decide.
router.put(
  "/:id/approve",
  tokenVerification(["Purchase", "Admin"]),
  approveIssueRequest,
);

router.put(
  "/:id/reject",
  tokenVerification(["Purchase", "Admin"]),
  rejectIssueRequest,
);

module.exports = router;
