-- CreateTable
CREATE TABLE `po_import_item_sub_item` (
    `id` VARCHAR(191) NOT NULL,
    `po_id` VARCHAR(191) NOT NULL,
    `po_import_invoice_id` VARCHAR(191) NOT NULL,
    `sub_item` VARCHAR(191) NOT NULL,
    `unit` VARCHAR(191) NOT NULL,
    `upload_quantity` DECIMAL(12, 3) NOT NULL,
    `receive_quantity` DECIMAL(12, 3) NOT NULL DEFAULT 0,
    `good_quantity` DECIMAL(12, 3) NOT NULL DEFAULT 0,
    `damage_quantity` DECIMAL(12, 3) NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,

    UNIQUE INDEX `po_import_item_sub_item_po_import_invoice_id_sub_item_key`(`po_import_invoice_id`, `sub_item`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `po_import_item_sub_item` ADD CONSTRAINT `po_import_item_sub_item_po_id_fkey` FOREIGN KEY (`po_id`) REFERENCES `PurchaseOrder`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `po_import_item_sub_item` ADD CONSTRAINT `po_import_item_sub_item_po_import_invoice_id_fkey` FOREIGN KEY (`po_import_invoice_id`) REFERENCES `po_import_invoice`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `po_import_item_sub_item` ADD CONSTRAINT `po_import_item_sub_item_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `po_import_item_sub_item` ADD CONSTRAINT `po_import_item_sub_item_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

