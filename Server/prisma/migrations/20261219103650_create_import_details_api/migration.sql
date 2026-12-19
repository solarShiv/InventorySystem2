-- CreateTable
CREATE TABLE `po_import_detail` (
    `id` VARCHAR(191) NOT NULL,
    `purchase_order_id` VARCHAR(191) NOT NULL,
    `commercial_invoice_doc` VARCHAR(191) NULL,
    `country_origin_doc` VARCHAR(191) NULL,
    `packeging_list_doc` VARCHAR(191) NULL,
    `house_bill_of_loading` VARCHAR(191) NULL,
    `malter_bill_of_loading` VARCHAR(191) NULL,
    `container_details` JSON NULL,
    `hss_aggrement_doc` VARCHAR(191) NULL,
    `hss_invoice_doc` VARCHAR(191) NULL,
    `hss_insurance_doc` VARCHAR(191) NULL,
    `space_cert_doc` VARCHAR(191) NULL,
    `authority_letter_doc` VARCHAR(191) NULL,
    `re_letter_doc` VARCHAR(191) NULL,
    `transit_insurance_doc` VARCHAR(191) NULL,
    `out_of_charge_copy_doc` VARCHAR(191) NULL,
    `e_gate_pass_doc` VARCHAR(191) NULL,
    `custome_permission_doc` VARCHAR(191) NULL,
    `e_way_bill_doc` VARCHAR(191) NULL,
    `lr_copy_doc` VARCHAR(191) NULL,
    `lr_receiving_copy_doc` VARCHAR(191) NULL,
    `commercial_invoice_no` VARCHAR(191) NULL,
    `commercial_invoice_date` DATETIME(3) NULL,
    `commodity_discription` TEXT NULL,
    `quantity` INTEGER NULL,
    `unit` VARCHAR(191) NULL,
    `hbl_no` VARCHAR(191) NULL,
    `hbl_date` DATETIME(3) NULL,
    `mbl_no` VARCHAR(191) NULL,
    `mbl_date` DATETIME(3) NULL,
    `boe_no` VARCHAR(191) NULL,
    `boe_date` DATETIME(3) NULL,
    `ass_value` VARCHAR(191) NULL,
    `bcd_amount` DECIMAL(12, 2) NULL,
    `gst_amount` DECIMAL(12, 2) NULL,
    `sws_amount` DECIMAL(12, 2) NULL,
    `e_way_bill` VARCHAR(191) NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `po_import_detail` ADD CONSTRAINT `po_import_detail_purchase_order_id_fkey` FOREIGN KEY (`purchase_order_id`) REFERENCES `PurchaseOrder`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `po_import_detail` ADD CONSTRAINT `po_import_detail_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `po_import_detail` ADD CONSTRAINT `po_import_detail_updated_by_fkey` FOREIGN KEY (`updated_by`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
