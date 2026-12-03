import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { DESK_BILLING_CREATE_ROLES } from "../common/constants/desk-roles";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import { Roles } from "../common/decorators/roles.decorator";
import { AuthUser } from "../common/types/auth-user";
import { Role } from "../generated/prisma/client";
import { AdmissionsService } from "./admissions.service";
import {
  AddInpatientChargeDto,
  AssignBedDto,
  CancelAdmissionDto,
  CreateObservationDto,
  DischargeOrderDto,
  OrderAdmissionDto,
} from "./dto/admission.dto";
import { InpatientReportService } from "./inpatient-report.service";

// ADMIN and CEO always pass the roles guard.
const VIEW_ROLES = [
  Role.DOCTOR,
  Role.NURSE,
  Role.CASHIER,
  Role.RECEPTIONIST,
  Role.FRONT_DESK,
  Role.REPORTING_OFFICER,
] as const;
const BED_ROLES = [Role.NURSE, Role.FRONT_DESK, Role.RECEPTIONIST] as const;
const CLINICAL_ROLES = [Role.DOCTOR, Role.NURSE] as const;
const DISCHARGE_ROLES = [
  Role.NURSE,
  Role.CASHIER,
  Role.FRONT_DESK,
  Role.RECEPTIONIST,
] as const;

@ApiTags("Admissions (Inpatient)")
@ApiBearerAuth()
@Controller()
export class AdmissionsController {
  constructor(
    private readonly service: AdmissionsService,
    private readonly reports: InpatientReportService,
  ) {}

  /** Doctor orders admission from the consultation. */
  @Roles(Role.DOCTOR)
  @Post("encounters/:encounterId/admission")
  order(
    @Param("encounterId") encounterId: string,
    @Body() dto: OrderAdmissionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.order(encounterId, dto, user);
  }

  @Roles(...VIEW_ROLES)
  @Get("admissions")
  list(
    @Query("status") status?: string,
    @Query("wardId") wardId?: string,
    @Query("bedId") bedId?: string,
    @Query("patientId") patientId?: string,
  ) {
    return this.service.list({ status, wardId, bedId, patientId });
  }

  @Roles(...VIEW_ROLES)
  @Get("admissions/:id")
  findOne(@Param("id") id: string) {
    return this.service.findOne(id);
  }

  @Roles(...BED_ROLES)
  @Post("admissions/:id/assign-bed")
  assignBed(
    @Param("id") id: string,
    @Body() dto: AssignBedDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.assignBed(id, dto, user);
  }

  @Roles(...CLINICAL_ROLES)
  @Post("admissions/:id/cancel")
  cancel(
    @Param("id") id: string,
    @Body() dto: CancelAdmissionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.cancel(id, dto, user);
  }

  @Roles(...CLINICAL_ROLES)
  @Get("admissions/:id/observations")
  observations(@Param("id") id: string) {
    return this.service.observations(id);
  }

  @Roles(...CLINICAL_ROLES)
  @Post("admissions/:id/observations")
  addObservation(
    @Param("id") id: string,
    @Body() dto: CreateObservationDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.addObservation(id, dto, user);
  }

  @Roles(...VIEW_ROLES)
  @Get("admissions/:id/bill")
  bill(@Param("id") id: string) {
    return this.service.bill(id);
  }

  @Roles(...CLINICAL_ROLES, ...DESK_BILLING_CREATE_ROLES)
  @Post("admissions/:id/charges")
  addCharge(
    @Param("id") id: string,
    @Body() dto: AddInpatientChargeDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.addCharge(id, dto, user);
  }

  @Roles(Role.DOCTOR)
  @Post("admissions/:id/discharge-order")
  orderDischarge(
    @Param("id") id: string,
    @Body() dto: DischargeOrderDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.orderDischarge(id, dto, user);
  }

  @Roles(Role.DOCTOR)
  @Post("admissions/:id/discharge-order/revoke")
  revokeDischarge(@Param("id") id: string, @CurrentUser() user: AuthUser) {
    return this.service.revokeDischarge(id, user);
  }

  @Roles(...DISCHARGE_ROLES)
  @Post("admissions/:id/discharge")
  discharge(@Param("id") id: string, @CurrentUser() user: AuthUser) {
    return this.service.completeDischarge(id, user);
  }

  @Roles(Role.REPORTING_OFFICER, Role.CASHIER)
  @Get("reports/inpatient")
  report(@Query("from") from?: string, @Query("to") to?: string) {
    const start = from
      ? new Date(from)
      : new Date(new Date().setHours(0, 0, 0, 0));
    const end = to ? new Date(to) : new Date();
    return this.reports.report(start, end);
  }
}
