-- AlterTable
ALTER TABLE `PurchaseOrderBill` 
    ADD COLUMN `challan_name` VARCHAR(191) NULL,
    ADD COLUMN `challan_number` VARCHAR(191) NULL,
    ADD COLUMN `challan_url` VARCHAR(191) NULL,
    MODIFY `fileName` VARCHAR(191) NULL,
    MODIFY `fileUrl` VARCHAR(191) NULL,
    MODIFY `mimeType` VARCHAR(191) NULL;