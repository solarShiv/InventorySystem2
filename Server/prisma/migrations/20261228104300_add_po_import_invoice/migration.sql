-- CreateTable
CREATE TABLE `po_import_invoice` (
    `id` VARCHAR(191) NOT NULL,
    `po_import_detail_id` VARCHAR(191) NOT NULL,
    `commercial_invoice_no` VARCHAR(191) NULL,
    `commercial_invoice_date` DATETIME(3) NULL,
    `item_id` VARCHAR(191) NOT NULL,
    `source` VARCHAR(191) NOT NULL,
    `commodity_description` TEXT NULL,
    `quantity` DECIMAL(12, 3) NOT NULL,
    `unit` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `po_import_invoice_po_import_detail_id_idx`(`po_import_detail_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `po_import_invoice` ADD CONSTRAINT `po_import_invoice_po_import_detail_id_fkey` FOREIGN KEY (`po_import_detail_id`) REFERENCES `po_import_detail`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

