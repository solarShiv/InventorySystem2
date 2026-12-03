/*
  Warnings:

  - You are about to drop the column `debitNoteId` on the `purchaseorderbill` table. All the data in the column will be lost.

*/
-- DropForeignKey
ALTER TABLE `PurchaseOrderBill` DROP FOREIGN KEY `PurchaseOrderBill_debitNoteId_fkey`;

-- DropIndex
DROP INDEX `PurchaseOrderBill_debitNoteId_fkey` ON `PurchaseOrderBill`;

-- AlterTable
ALTER TABLE `PurchaseOrderBill` DROP COLUMN `debitNoteId`,
    ADD COLUMN `challan_name` VARCHAR(191) NULL,
    ADD COLUMN `challan_number` VARCHAR(191) NULL,
    ADD COLUMN `challan_url` VARCHAR(191) NULL,
    MODIFY `fileName` VARCHAR(191) NULL,
    MODIFY `fileUrl` VARCHAR(191) NULL,
    MODIFY `mimeType` VARCHAR(191) NULL;