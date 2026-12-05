-- Turns User.department_id into a real foreign key.
--
-- The schema previously declared User.department as an implicit many-to-many
-- (department[] <-> User[]), which Prisma backs with a `_UserTodepartment`
-- join table that was never created -- so any query touching the relation
-- failed with P2021. department_id already existed but no relation used it.
--
-- ON DELETE SET NULL: deleting a department detaches its users rather than
-- deleting them. The API still refuses the delete while users are attached.

-- CreateIndex
CREATE INDEX `User_department_id_fkey` ON `User`(`department_id`);

-- AddForeignKey
ALTER TABLE `User` ADD CONSTRAINT `User_department_id_fkey` FOREIGN KEY (`department_id`) REFERENCES `department`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
