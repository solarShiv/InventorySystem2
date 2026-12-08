
CREATE TABLE `field_emp_account` (
    `id` VARCHAR(191) NOT NULL,
    `emp_id` VARCHAR(191) NOT NULL,
    `adhar` VARCHAR(191) NULL,
    `pen` VARCHAR(191) NULL,
    `ac_holder_name` VARCHAR(191) NOT NULL,
    `ac_no` VARCHAR(191) NOT NULL,
    `ac_ifsc` VARCHAR(191) NOT NULL,
    `ac_bank_name` VARCHAR(191) NOT NULL,
    `created_by` VARCHAR(191) NOT NULL,
    `updated_by` VARCHAR(191) NOT NULL,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;