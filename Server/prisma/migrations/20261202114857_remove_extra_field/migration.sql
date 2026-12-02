/*
  Warnings:

  - You are about to drop the column `service_Process_RecordId` on the `direct_item_issue_with_approval` table. All the data in the column will be lost.

*/
-- DropForeignKey
ALTER TABLE `direct_item_issue_with_approval` DROP FOREIGN KEY `direct_item_issue_with_approval_service_Process_RecordId_fkey`;

-- DropIndex
DROP INDEX `direct_item_issue_with_approval_service_Process_RecordId_fkey` ON `direct_item_issue_with_approval`;

-- AlterTable
ALTER TABLE `direct_item_issue_with_approval` DROP COLUMN `service_Process_RecordId`;
