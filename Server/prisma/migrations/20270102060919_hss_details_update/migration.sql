-- AlterTable
ALTER TABLE `po_import_detail` ADD COLUMN `hss_invoice_amount` DECIMAL(12, 2) NULL,
    ADD COLUMN `hss_invoice_date` DATETIME(3) NULL,
    ADD COLUMN `hss_invoice_no` VARCHAR(191) NULL;


-- CreateTable
CREATE TABLE `hss_multi_info` (
    `id` VARCHAR(191) NOT NULL,
    `invoice_no` VARCHAR(191) NOT NULL,
    `invoice_doc` VARCHAR(191) NOT NULL,
    `date` DATETIME(3) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `po_import_id` VARCHAR(191) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `hss_multi_info` ADD CONSTRAINT `hss_multi_info_po_import_id_fkey` FOREIGN KEY (`po_import_id`) REFERENCES `po_import_detail`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
