-- CreateIndex: speeds up received-items list sorted by receivedDate
CREATE INDEX `PurchaseOrderReceipt_receivedDate_idx` ON `PurchaseOrderReceipt`(`receivedDate`);
