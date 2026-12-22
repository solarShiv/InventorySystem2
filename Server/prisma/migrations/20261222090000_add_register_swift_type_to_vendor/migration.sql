-- AlterTable
-- Existing vendors get type = 'DOMESTIC' (MySQL fills a NOT NULL ENUM column
-- with its first value when the column is added).
ALTER TABLE `Vendor` ADD COLUMN `register_no` VARCHAR(191) NULL,
    ADD COLUMN `swift_code` VARCHAR(191) NULL,
    ADD COLUMN `type` ENUM('DOMESTIC', 'IMPORT') NOT NULL;
