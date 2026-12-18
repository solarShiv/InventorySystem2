

-- AlterTable
ALTER TABLE `PurchaseOrder` ADD COLUMN `type` ENUM('DOMESTIC', 'IMPORT') NOT NULL;

-- AlterTable
ALTER TABLE `PurchaseOrderBill` DROP COLUMN `debitNoteId`,
    ADD COLUMN `one_time_lock` VARCHAR(191) NULL,
    ADD COLUMN `reg_of_transport` VARCHAR(191) NULL;

