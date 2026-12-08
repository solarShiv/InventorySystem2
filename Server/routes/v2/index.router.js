const router = require("express").Router();
const storeKeeperRouter = require("./rowMaterial/storeKeeper.router");
const purchaseOrderRouter = require("./rowMaterial/purchaseOrder.router");
const departmentRouter = require("./common/department.router");
const servicePersonRouter = require("./servicePerson.router");

router.use("/store-keeper", storeKeeperRouter);
router.use("/purchase", purchaseOrderRouter);
router.use("/common/department", departmentRouter);
router.use("/service", servicePersonRouter);

module.exports = router;
