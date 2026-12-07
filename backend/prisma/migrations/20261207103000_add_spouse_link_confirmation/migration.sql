-- CreateEnum
CREATE TYPE "spouse_link_confirmation" AS ENUM ('CONFIRMED', 'DECLINED');

-- AlterTable
ALTER TABLE "spouses" ADD COLUMN "link_confirmation" "spouse_link_confirmation";
