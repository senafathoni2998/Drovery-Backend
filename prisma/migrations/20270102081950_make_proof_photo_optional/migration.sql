-- AlterTable
ALTER TABLE "proof_of_delivery" ALTER COLUMN "photoUrl" DROP NOT NULL;

-- Every delivery used to get a random stock picture as its proof. Those were never photos of it.
UPDATE "proof_of_delivery" SET "photoUrl" = NULL WHERE "photoUrl" LIKE 'https://picsum.photos/%';
