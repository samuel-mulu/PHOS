import { Module } from "@nestjs/common";
import { BillingModule } from "../billing/billing.module";
import { EncountersModule } from "../encounters/encounters.module";
import { AdmissionsController } from "./admissions.controller";
import { AdmissionsService } from "./admissions.service";
import { InpatientBillingService } from "./inpatient-billing.service";
import { InpatientReportService } from "./inpatient-report.service";

@Module({
  imports: [BillingModule, EncountersModule],
  controllers: [AdmissionsController],
  providers: [
    AdmissionsService,
    InpatientBillingService,
    InpatientReportService,
  ],
  exports: [InpatientReportService],
})
export class AdmissionsModule {}
