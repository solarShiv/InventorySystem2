-- CreateIndex
CREATE UNIQUE INDEX `equipment_contractor_id_equipment_number_key` ON `equipment`(`contractor_id`, `equipment_number`);
