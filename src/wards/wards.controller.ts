import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../common/decorators/current-user.decorator";
import { Roles } from "../common/decorators/roles.decorator";
import { AuthUser } from "../common/types/auth-user";
import { Role } from "../generated/prisma/client";
import {
  CreateBedDto,
  CreateWardDto,
  SetBedStatusDto,
  UpdateBedDto,
  UpdateWardDto,
} from "./dto/ward.dto";
import { WardsService } from "./wards.service";

/** Ward / bed configuration (ADMIN and CEO always pass the roles guard). */
const SETUP_ROLES = [Role.ADMIN, Role.IT_ADMIN] as const;
/** Housekeeping: mark a cleaned bed ready, or take a bed out of service. */
const HOUSEKEEPING_ROLES = [
  Role.NURSE,
  Role.FRONT_DESK,
  Role.RECEPTIONIST,
] as const;

@ApiTags("Wards & Beds")
@ApiBearerAuth()
@Controller()
export class WardsController {
  constructor(private readonly service: WardsService) {}

  @Get("wards")
  list(@Query("includeInactive") includeInactive?: string) {
    return this.service.list(includeInactive === "true");
  }

  @Get("wards/occupancy")
  occupancy() {
    return this.service.occupancy();
  }

  @Roles(...SETUP_ROLES)
  @Post("wards")
  createWard(@Body() dto: CreateWardDto, @CurrentUser() user: AuthUser) {
    return this.service.createWard(dto, user.id);
  }

  @Roles(...SETUP_ROLES)
  @Patch("wards/:id")
  updateWard(
    @Param("id") id: string,
    @Body() dto: UpdateWardDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.updateWard(id, dto, user.id);
  }

  @Roles(...SETUP_ROLES)
  @Post("wards/:id/beds")
  createBed(
    @Param("id") wardId: string,
    @Body() dto: CreateBedDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.createBed(wardId, dto, user.id);
  }

  @Roles(...SETUP_ROLES)
  @Patch("beds/:id")
  updateBed(
    @Param("id") id: string,
    @Body() dto: UpdateBedDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.updateBed(id, dto, user.id);
  }

  @Roles(...SETUP_ROLES, ...HOUSEKEEPING_ROLES)
  @Patch("beds/:id/status")
  setBedStatus(
    @Param("id") id: string,
    @Body() dto: SetBedStatusDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.setBedStatus(id, dto, user.id);
  }
}
