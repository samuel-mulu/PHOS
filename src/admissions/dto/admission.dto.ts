import { Type } from "class-transformer";
import {
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from "class-validator";
import { DischargeType } from "../../generated/prisma/client";

export class OrderAdmissionDto {
  @IsString() @MinLength(3) @MaxLength(500) admitReason!: string;
  @IsOptional() @IsString() @MaxLength(500) admittingDiagnosis?: string;
  @IsOptional() @IsUUID() requestedWardId?: string;
}

export class AssignBedDto {
  @IsUUID() bedId!: string;
}

export class CancelAdmissionDto {
  @IsString() @MinLength(3) @MaxLength(300) reason!: string;
}

export class CreateObservationDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(25)
  @Max(45)
  temperatureC?: number;
  @IsOptional() @IsInt() @Min(20) @Max(250) pulse?: number;
  @IsOptional() @IsInt() @Min(4) @Max(80) respiratoryRate?: number;
  @IsOptional() @IsInt() @Min(40) @Max(300) bpSystolic?: number;
  @IsOptional() @IsInt() @Min(20) @Max(200) bpDiastolic?: number;
  @IsOptional() @IsInt() @Min(50) @Max(100) spo2?: number;
  @IsOptional() @IsInt() @Min(0) @Max(10) painScore?: number;
  @IsOptional() @IsInt() @Min(0) @Max(20000) intakeMl?: number;
  @IsOptional() @IsInt() @Min(0) @Max(20000) outputMl?: number;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

/** Add a catalog service (serviceId) or a custom line (description + price). */
export class AddInpatientChargeDto {
  @IsOptional() @IsUUID() serviceId?: string;
  @ValidateIf((o: AddInpatientChargeDto) => !o.serviceId)
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  description?: string;
  @ValidateIf((o: AddInpatientChargeDto) => !o.serviceId)
  @IsInt()
  @Min(1)
  unitPriceCents?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1000) quantity?: number;
}

export class DischargeOrderDto {
  @IsEnum(DischargeType) dischargeType!: DischargeType;
  @IsString() @MinLength(2) @MaxLength(500) dischargeDiagnosis!: string;
  @IsString() @MinLength(3) @MaxLength(4000) dischargeSummary!: string;
  @IsOptional() @IsString() @MaxLength(500) conditionAtDischarge?: string;
  @IsOptional() @IsString() @MaxLength(2000) dischargeInstructions?: string;
  @IsOptional() @IsString() @MaxLength(1000) followUpPlan?: string;
}
