

-- AlterTable
ALTER TABLE `purchaseorder` ADD COLUMN `type` ENUM('DOMESTIC', 'IMPORT') NOT NULL;

-- AlterTable
ALTER TABLE `purchaseorderbill` DROP COLUMN `debitNoteId`,
    ADD COLUMN `one_time_lock` VARCHAR(191) NULL,
    ADD COLUMN `reg_of_transport` VARCHAR(191) NULL;

