ALTER TABLE `po_import_detail` MODIFY `boe_no` VARCHAR(191) NOT NULL;

-- AlterTable
ALTER TABLE `PurchaseOrderReceipt` ADD COLUMN `po_import_detail_id` VARCHAR(191) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `po_import_detail_boe_no_key` ON `po_import_detail`(`boe_no`);

-- CreateIndex
CREATE UNIQUE INDEX `po_import_detail_purchase_order_id_boe_no_key` ON `po_import_detail`(`purchase_order_id`, `boe_no`);

-- CreateIndex
CREATE INDEX `PurchaseOrderReceipt_po_import_detail_id_idx` ON `PurchaseOrderReceipt`(`po_import_detail_id`);

-- AddForeignKey
ALTER TABLE `PurchaseOrderReceipt` ADD CONSTRAINT `PurchaseOrderReceipt_po_import_detail_id_fkey` FOREIGN KEY (`po_import_detail_id`) REFERENCES `po_import_detail`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;