const router = require("express").Router();
const storeKeeperRouter = require("./rowMaterial/storeKeeper.router");
const purchaseOrderRouter = require("./rowMaterial/purchaseOrder.router");
const termsConditionRouter = require("./rowMaterial/termsCondition.router");
const departmentRouter = require("./common/department.router");
const itemUseAreaRouter = require("./common/itemUseArea.router");
const servicePersonRouter = require("./servicePerson.router");
const megaProjectRouter = require("./megaProject.router");
const vendorLoginRouter = require("./vendorLogin/vendorLogin.router");

router.use("/store-keeper", storeKeeperRouter);
router.use("/purchase", purchaseOrderRouter);
router.use("/terms-condition", termsConditionRouter);
router.use("/common/department", departmentRouter);
router.use("/common/item-use-area", itemUseAreaRouter);
router.use("/service", servicePersonRouter);
router.use("/mega-project", megaProjectRouter);
router.use("/vendor-login", vendorLoginRouter);

module.exports = router;
