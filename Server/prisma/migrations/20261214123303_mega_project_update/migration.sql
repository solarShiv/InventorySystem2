/*
  Warnings:

  - You are about to drop the column `debitNoteId` on the `purchaseorderbill` table. All the data in the column will be lost.

*/
-- DropForeignKey
ALTER TABLE `purchaseorderbill` DROP FOREIGN KEY `PurchaseOrderBill_debitNoteId_fkey`;

-- DropIndex
DROP INDEX `PurchaseOrderBill_debitNoteId_fkey` ON `purchaseorderbill`;

-- AlterTable
ALTER TABLE `purchaseorderbill` DROP COLUMN `debitNoteId`;

-- CreateTable
CREATE TABLE `pv_module` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `category` VARCHAR(191) NOT NULL,
    `watt` VARCHAR(191) NOT NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `pv_module_name_category_watt_key`(`name`, `category`, `watt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `table_configuration_list` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `table_configuration_list_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `mega_project` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `capacity` VARCHAR(191) NOT NULL,
    `client` VARCHAR(191) NOT NULL,
    `consultant` VARCHAR(191) NOT NULL,
    `epc` VARCHAR(191) NOT NULL,
    `plant_capacity_ac` VARCHAR(191) NOT NULL,
    `plant_capacity_dc` VARCHAR(191) NOT NULL,
    `pv_module_datasheet` VARCHAR(191) NOT NULL,
    `site_location` VARCHAR(191) NOT NULL,
    `table_configuration` JSON NOT NULL,
    `table_plate` JSON NULL,
    `tilt_angle` VARCHAR(191) NOT NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `m_p_structure_item` (
    `id` VARCHAR(191) NOT NULL,
    `item_Id` VARCHAR(191) NOT NULL,
    `sectinal_details` VARCHAR(191) NULL,
    `quantity` INTEGER NOT NULL,
    `grade_of_steel` VARCHAR(191) NULL,
    `material` VARCHAR(191) NOT NULL,
    `material_thikness` VARCHAR(191) NULL,
    `length` VARCHAR(191) NULL,
    `unit_weight` VARCHAR(191) NULL,
    `component_weight` VARCHAR(191) NULL,
    `total_weight` VARCHAR(191) NULL,
    `total_weight_with_gal` VARCHAR(191) NULL,
    `total_quantity` VARCHAR(191) NULL,
    `total_weight_of_table` VARCHAR(191) NULL,
    `item_type` VARCHAR(191) NOT NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    `table_config_name` VARCHAR(191) NOT NULL,
    `mega_project_id` VARCHAR(191) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `m_p_mounting_structure_item` (
    `id` VARCHAR(191) NOT NULL,
    `connection_description` VARCHAR(191) NOT NULL,
    `item_id` VARCHAR(191) NOT NULL,
    `item_length` VARCHAR(191) NULL,
    `material_desc` VARCHAR(191) NULL,
    `no_of_set_table` INTEGER NULL,
    `quantity` INTEGER NOT NULL,
    `table_config_name` VARCHAR(191) NOT NULL,
    `mega_project_id` VARCHAR(191) NOT NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `m_p_common_item` (
    `id` VARCHAR(191) NOT NULL,
    `item_id` VARCHAR(191) NOT NULL,
    `specification` VARCHAR(191) NULL,
    `unit` VARCHAR(191) NOT NULL,
    `quantity` VARCHAR(191) NOT NULL,
    `remark` VARCHAR(191) NOT NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    `mega_project_id` VARCHAR(191) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `m_p_structure_item` ADD CONSTRAINT `m_p_structure_item_mega_project_id_fkey` FOREIGN KEY (`mega_project_id`) REFERENCES `mega_project`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `m_p_mounting_structure_item` ADD CONSTRAINT `m_p_mounting_structure_item_mega_project_id_fkey` FOREIGN KEY (`mega_project_id`) REFERENCES `mega_project`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- RenameIndex
ALTER TABLE `payment` RENAME INDEX `Payment_debitNoteId_idx` TO `Payment_debitNoteId_fkey`;

-- RenameIndex
ALTER TABLE `payment` RENAME INDEX `Payment_poId_idx` TO `Payment_poId_fkey`;
