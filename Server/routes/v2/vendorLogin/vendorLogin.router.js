const router = require("express").Router();
const {
  tokenVerification,
} = require("../../../middlewares/rawMaterialMiddlewares/tokenVerification");
const {
  vendorTokenVerification,
} = require("../../../controllers/v2/vendorLogin/vendorLogin.middleware");
const {
  createAccount,
  sendAccountLink,
  getAccounts,
  login,
  refresh,
  forgotPassword,
  setPassword,
  changePassword,
  logout,
  getProfile,
} = require("../../../controllers/v2/vendorLogin/vendorLogin.controller");

// Staff: manage vendor logins
const staffOnly = tokenVerification(["Purchase", "Admin"]);
router.get("/accounts", staffOnly, getAccounts);
router.post("/accounts", staffOnly, createAccount);
router.post("/accounts/:vendorId/send-link", staffOnly, sendAccountLink);

// Vendor: no token needed
router.post("/login", login);
router.post("/refresh-token", refresh);
router.post("/forgot-password", forgotPassword);
router.post("/set-password", setPassword);

// Vendor: logged in
router.get("/me", vendorTokenVerification, getProfile);
router.post("/change-password", vendorTokenVerification, changePassword);
router.post("/logout", vendorTokenVerification, logout);

module.exports = router;
