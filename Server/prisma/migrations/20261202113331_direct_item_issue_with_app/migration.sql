-- CreateTable
CREATE TABLE `direct_item_issue_with_approval` (
    `id` VARCHAR(191) NOT NULL,
    `warehouseId` VARCHAR(191) NULL,
    `rawMaterialIssued` JSON NULL,
    `issuedBy` VARCHAR(191) NULL,
    `issuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `remarks` VARCHAR(191) NULL,
    `updatedAt` DATETIME(3) NULL,
    `updatedBy` VARCHAR(191) NULL,
    `department` VARCHAR(191) NULL,
    `issuedToName` VARCHAR(191) NULL,
    `proof_video` VARCHAR(191) NULL,
    `equipment_id` VARCHAR(191) NOT NULL,
    `status` ENUM('Pending', 'Approved', 'Reject') NOT NULL DEFAULT 'Pending',
    `service_Process_RecordId` VARCHAR(191) NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `direct_item_issue_with_approval` ADD CONSTRAINT `direct_item_issue_with_approval_equipment_id_fkey` FOREIGN KEY (`equipment_id`) REFERENCES `equipment`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `direct_item_issue_with_approval` ADD CONSTRAINT `direct_item_issue_with_approval_issuedBy_fkey` FOREIGN KEY (`issuedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `direct_item_issue_with_approval` ADD CONSTRAINT `direct_item_issue_with_approval_updatedBy_fkey` FOREIGN KEY (`updatedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `direct_item_issue_with_approval` ADD CONSTRAINT `direct_item_issue_with_approval_service_Process_RecordId_fkey` FOREIGN KEY (`service_Process_RecordId`) REFERENCES `Service_Process_Record`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
