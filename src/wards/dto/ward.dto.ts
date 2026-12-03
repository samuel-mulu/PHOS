import { ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";

export class CreateWardDto {
  @ApiPropertyOptional({ description: "Defaults to the clinic's facility" })
  @IsOptional()
  @IsUUID()
  facilityId?: string;
  @IsString() @MinLength(1) @MaxLength(20) code!: string;
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  /** Bed price per started 24h, in cents. */
  @IsInt() @Min(0) dailyRateCents!: number;
}

export class UpdateWardDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20) code?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @IsInt() @Min(0) dailyRateCents?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateBedDto {
  @IsString() @MinLength(1) @MaxLength(20) code!: string;
  @IsOptional() @IsString() @MaxLength(200) notes?: string;
}

export class UpdateBedDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20) code?: string;
  @IsOptional() @IsString() @MaxLength(200) notes?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

/** Manual bed states. OCCUPIED is only set by admitting a patient. */
export const MANUAL_BED_STATUSES = [
  "AVAILABLE",
  "CLEANING",
  "MAINTENANCE",
] as const;

export class SetBedStatusDto {
  @IsIn(MANUAL_BED_STATUSES) status!: (typeof MANUAL_BED_STATUSES)[number];
}
