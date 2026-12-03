-- Labor follow-up chart (paper form columns): RR, T, CX effacement, station,
-- remark per row; Hgb and working diagnosis on the labor admission.
ALTER TABLE "labor_monitoring_entries" ADD COLUMN IF NOT EXISTS "respiratory_rate" INTEGER;
ALTER TABLE "labor_monitoring_entries" ADD COLUMN IF NOT EXISTS "temperature_c" DECIMAL(4,1);
ALTER TABLE "labor_monitoring_entries" ADD COLUMN IF NOT EXISTS "cervical_effacement_pct" INTEGER;
ALTER TABLE "labor_monitoring_entries" ADD COLUMN IF NOT EXISTS "station" TEXT;
ALTER TABLE "labor_monitoring_entries" ADD COLUMN IF NOT EXISTS "remark" TEXT;
ALTER TABLE "labor_admissions" ADD COLUMN IF NOT EXISTS "hemoglobin_g_dl" DECIMAL(4,1);
ALTER TABLE "labor_admissions" ADD COLUMN IF NOT EXISTS "diagnosis" TEXT;
