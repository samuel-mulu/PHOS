-- Inpatient bed management: wards, beds, admissions, vitals rounds.
-- New enum VALUES are added here but never used in this same script
-- (Postgres forbids using a value added in the same transaction).

-- AlterEnum
ALTER TYPE "EncounterStatus" ADD VALUE IF NOT EXISTS 'WAITING_ADMISSION';
ALTER TYPE "EncounterStatus" ADD VALUE IF NOT EXISTS 'ADMITTED';
ALTER TYPE "InvoiceItemType" ADD VALUE IF NOT EXISTS 'BED';
ALTER TYPE "ClinicalMessageAuthorSide" ADD VALUE IF NOT EXISTS 'NURSE';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ADMISSION_ORDERED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PATIENT_ADMITTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'DISCHARGE_ORDERED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PATIENT_DISCHARGED';

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "BedStatus" AS ENUM ('AVAILABLE', 'OCCUPIED', 'CLEANING', 'MAINTENANCE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "AdmissionStatus" AS ENUM ('PENDING_BED', 'ADMITTED', 'DISCHARGE_PENDING', 'DISCHARGED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "DischargeType" AS ENUM ('HOME', 'REFERRED', 'AGAINST_ADVICE', 'DIED', 'ABSCONDED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateSequence
CREATE SEQUENCE IF NOT EXISTS "admission_number_seq" START 1;

-- CreateTable
CREATE TABLE IF NOT EXISTS "wards" (
    "id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "daily_rate_cents" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "wards_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "beds" (
    "id" UUID NOT NULL,
    "ward_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "status" "BedStatus" NOT NULL DEFAULT 'AVAILABLE',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "beds_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "admissions" (
    "id" UUID NOT NULL,
    "admission_number" TEXT NOT NULL,
    "encounter_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "status" "AdmissionStatus" NOT NULL DEFAULT 'PENDING_BED',
    "ordered_by_id" UUID NOT NULL,
    "ordered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "admit_reason" TEXT NOT NULL,
    "admitting_diagnosis" TEXT,
    "requested_ward_id" UUID,
    "attending_doctor_id" UUID NOT NULL,
    "ward_id" UUID,
    "bed_id" UUID,
    "admitted_by_id" UUID,
    "admitted_at" TIMESTAMP(3),
    "discharge_ordered_by_id" UUID,
    "discharge_ordered_at" TIMESTAMP(3),
    "discharge_type" "DischargeType",
    "discharge_diagnosis" TEXT,
    "discharge_summary" TEXT,
    "condition_at_discharge" TEXT,
    "discharge_instructions" TEXT,
    "follow_up_plan" TEXT,
    "discharged_by_id" UUID,
    "discharged_at" TIMESTAMP(3),
    "cancel_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admissions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "inpatient_observations" (
    "id" UUID NOT NULL,
    "admission_id" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "temperature_c" DECIMAL(4,1),
    "pulse" INTEGER,
    "respiratory_rate" INTEGER,
    "bp_systolic" INTEGER,
    "bp_diastolic" INTEGER,
    "spo2" INTEGER,
    "pain_score" INTEGER,
    "intake_ml" INTEGER,
    "output_ml" INTEGER,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inpatient_observations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "wards_facility_id_code_key" ON "wards"("facility_id", "code");
CREATE UNIQUE INDEX IF NOT EXISTS "beds_ward_id_code_key" ON "beds"("ward_id", "code");
CREATE INDEX IF NOT EXISTS "beds_status_idx" ON "beds"("status");
CREATE UNIQUE INDEX IF NOT EXISTS "admissions_admission_number_key" ON "admissions"("admission_number");
CREATE UNIQUE INDEX IF NOT EXISTS "admissions_encounter_id_key" ON "admissions"("encounter_id");
CREATE INDEX IF NOT EXISTS "admissions_status_ward_id_idx" ON "admissions"("status", "ward_id");
CREATE INDEX IF NOT EXISTS "admissions_patient_id_status_idx" ON "admissions"("patient_id", "status");
CREATE INDEX IF NOT EXISTS "admissions_admitted_at_idx" ON "admissions"("admitted_at");
CREATE INDEX IF NOT EXISTS "admissions_discharged_at_idx" ON "admissions"("discharged_at");
CREATE INDEX IF NOT EXISTS "inpatient_observations_admission_id_recorded_at_idx" ON "inpatient_observations"("admission_id", "recorded_at");

-- Business guards (partial unique indexes; not expressible in Prisma schema)
-- One patient per bed while the stay is active.
CREATE UNIQUE INDEX IF NOT EXISTS "admissions_active_bed_key"
  ON "admissions"("bed_id") WHERE "status" IN ('ADMITTED', 'DISCHARGE_PENDING');
-- One active admission per patient.
CREATE UNIQUE INDEX IF NOT EXISTS "admissions_active_patient_key"
  ON "admissions"("patient_id") WHERE "status" IN ('PENDING_BED', 'ADMITTED', 'DISCHARGE_PENDING');
-- A bed day is posted at most once per invoice (source_id = 'BED:<admissionId>:<n>').
CREATE UNIQUE INDEX IF NOT EXISTS "invoice_items_bed_day_key"
  ON "invoice_items"("invoice_id", "source_id") WHERE "source_id" LIKE 'BED:%';

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "wards" ADD CONSTRAINT "wards_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ALTER TABLE "beds" ADD CONSTRAINT "beds_ward_id_fkey" FOREIGN KEY ("ward_id") REFERENCES "wards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_encounter_id_fkey" FOREIGN KEY ("encounter_id") REFERENCES "encounters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_ordered_by_id_fkey" FOREIGN KEY ("ordered_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_attending_doctor_id_fkey" FOREIGN KEY ("attending_doctor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_requested_ward_id_fkey" FOREIGN KEY ("requested_ward_id") REFERENCES "wards"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_ward_id_fkey" FOREIGN KEY ("ward_id") REFERENCES "wards"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_bed_id_fkey" FOREIGN KEY ("bed_id") REFERENCES "beds"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_admitted_by_id_fkey" FOREIGN KEY ("admitted_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_discharge_ordered_by_id_fkey" FOREIGN KEY ("discharge_ordered_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  ALTER TABLE "admissions" ADD CONSTRAINT "admissions_discharged_by_id_fkey" FOREIGN KEY ("discharged_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  ALTER TABLE "inpatient_observations" ADD CONSTRAINT "inpatient_observations_admission_id_fkey" FOREIGN KEY ("admission_id") REFERENCES "admissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ALTER TABLE "inpatient_observations" ADD CONSTRAINT "inpatient_observations_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
