-- CreateTable: MaterialReturn was added to schema.prisma in 57be98a without a migration
CREATE TABLE `MaterialReturn` (
    `id` VARCHAR(191) NOT NULL,
    `empId` VARCHAR(191) NULL,
    `rawMaterialId` VARCHAR(191) NULL,
    `installationItemId` VARCHAR(191) NULL,
    `returnedQty` DOUBLE NOT NULL,
    `unit` VARCHAR(191) NULL,
    `warehouseId` VARCHAR(191) NULL,
    `returnedBy` VARCHAR(191) NULL,
    `remarks` VARCHAR(191) NULL,
    `returnedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `MaterialReturn_empId_idx`(`empId`),
    INDEX `MaterialReturn_rawMaterialId_idx`(`rawMaterialId`),
    INDEX `MaterialReturn_returnedBy_idx`(`returnedBy`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `MaterialReturn` ADD CONSTRAINT `MaterialReturn_empId_fkey` FOREIGN KEY (`empId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `MaterialReturn` ADD CONSTRAINT `MaterialReturn_returnedBy_fkey` FOREIGN KEY (`returnedBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `MaterialReturn` ADD CONSTRAINT `MaterialReturn_rawMaterialId_fkey` FOREIGN KEY (`rawMaterialId`) REFERENCES `RawMaterial`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

