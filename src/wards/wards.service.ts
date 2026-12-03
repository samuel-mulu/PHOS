import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import {
  CreateBedDto,
  CreateWardDto,
  SetBedStatusDto,
  UpdateBedDto,
  UpdateWardDto,
} from "./dto/ward.dto";

const ACTIVE_STAY = ["ADMITTED", "DISCHARGE_PENDING"] as const;

function duplicate(err: unknown, message: string): never {
  if (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === "P2002"
  )
    throw new ConflictException(message);
  throw err;
}

@Injectable()
export class WardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Wards with beds and, for occupied beds, the current patient. */
  async list(includeInactive = false) {
    return this.prisma.ward.findMany({
      where: { deletedAt: null, ...(includeInactive ? {} : { active: true }) },
      orderBy: { code: "asc" },
      include: {
        beds: {
          where: {
            deletedAt: null,
            ...(includeInactive ? {} : { active: true }),
          },
          orderBy: { code: "asc" },
          include: {
            // How many patients this bed has served (every stay that got a bed).
            _count: { select: { admissions: true } },
            admissions: {
              where: { status: { in: [...ACTIVE_STAY] } },
              take: 1,
              select: {
                id: true,
                admissionNumber: true,
                status: true,
                admittedAt: true,
                dischargeOrderedAt: true,
                patient: {
                  select: {
                    id: true,
                    patientNumber: true,
                    firstName: true,
                    middleName: true,
                    lastName: true,
                    sex: true,
                    dateOfBirth: true,
                  },
                },
                encounter: {
                  select: {
                    invoice: {
                      select: {
                        totalCents: true,
                        paidCents: true,
                        waivedCents: true,
                        deferredCents: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  async occupancy() {
    const beds = await this.prisma.bed.findMany({
      where: {
        deletedAt: null,
        active: true,
        ward: { active: true, deletedAt: null },
      },
      select: { wardId: true, status: true },
    });
    const wards = await this.prisma.ward.findMany({
      where: { deletedAt: null, active: true },
      select: { id: true, code: true, name: true },
      orderBy: { code: "asc" },
    });
    const blank = () => ({
      total: 0,
      AVAILABLE: 0,
      OCCUPIED: 0,
      CLEANING: 0,
      MAINTENANCE: 0,
    });
    const totals = blank();
    const byWard = new Map(wards.map((w) => [w.id, { ...w, ...blank() }]));
    for (const bed of beds) {
      totals.total += 1;
      totals[bed.status] += 1;
      const row = byWard.get(bed.wardId);
      if (row) {
        row.total += 1;
        row[bed.status] += 1;
      }
    }
    return { totals, wards: [...byWard.values()] };
  }

  private async defaultFacilityId() {
    const facility = await this.prisma.facility.findFirst({
      where: { active: true, deletedAt: null },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!facility) throw new BadRequestException("No active facility set up");
    return facility.id;
  }

  async createWard(dto: CreateWardDto, actorId: string) {
    const facilityId = dto.facilityId ?? (await this.defaultFacilityId());
    try {
      const ward = await this.prisma.ward.create({
        data: {
          facilityId,
          code: dto.code.trim().toUpperCase(),
          name: dto.name.trim(),
          dailyRateCents: dto.dailyRateCents,
        },
      });
      await this.audit.create({
        actorId,
        action: "ward.created",
        entityType: "Ward",
        entityId: ward.id,
        newValues: {
          code: ward.code,
          name: ward.name,
          dailyRateCents: ward.dailyRateCents,
        },
      });
      return ward;
    } catch (err) {
      duplicate(err, "A ward with this code already exists");
    }
  }

  async updateWard(id: string, dto: UpdateWardDto, actorId: string) {
    const current = await this.prisma.ward.findFirst({
      where: { id, deletedAt: null },
    });
    if (!current) throw new NotFoundException("Ward not found");
    if (dto.active === false) {
      const busy = await this.prisma.admission.count({
        where: { wardId: id, status: { in: [...ACTIVE_STAY] } },
      });
      if (busy)
        throw new ConflictException(
          "Ward still has admitted patients - discharge or move them first",
        );
    }
    try {
      const ward = await this.prisma.ward.update({
        where: { id },
        data: {
          ...(dto.code != null ? { code: dto.code.trim().toUpperCase() } : {}),
          ...(dto.name != null ? { name: dto.name.trim() } : {}),
          ...(dto.dailyRateCents != null
            ? { dailyRateCents: dto.dailyRateCents }
            : {}),
          ...(dto.active != null ? { active: dto.active } : {}),
        },
      });
      await this.audit.create({
        actorId,
        action: "ward.updated",
        entityType: "Ward",
        entityId: id,
        oldValues: {
          code: current.code,
          name: current.name,
          dailyRateCents: current.dailyRateCents,
          active: current.active,
        },
        newValues: { ...dto },
      });
      return ward;
    } catch (err) {
      duplicate(err, "A ward with this code already exists");
    }
  }

  async createBed(wardId: string, dto: CreateBedDto, actorId: string) {
    const ward = await this.prisma.ward.findFirst({
      where: { id: wardId, deletedAt: null },
    });
    if (!ward) throw new NotFoundException("Ward not found");
    try {
      const bed = await this.prisma.bed.create({
        data: {
          wardId,
          code: dto.code.trim().toUpperCase(),
          notes: dto.notes?.trim() || null,
        },
      });
      await this.audit.create({
        actorId,
        action: "bed.created",
        entityType: "Bed",
        entityId: bed.id,
        newValues: { wardId, code: bed.code },
      });
      return bed;
    } catch (err) {
      duplicate(err, "This ward already has a bed with that code");
    }
  }

  async updateBed(id: string, dto: UpdateBedDto, actorId: string) {
    const bed = await this.prisma.bed.findFirst({
      where: { id, deletedAt: null },
    });
    if (!bed) throw new NotFoundException("Bed not found");
    if (dto.active === false && bed.status === "OCCUPIED")
      throw new ConflictException(
        "Bed is occupied - discharge the patient first",
      );
    try {
      const updated = await this.prisma.bed.update({
        where: { id },
        data: {
          ...(dto.code != null ? { code: dto.code.trim().toUpperCase() } : {}),
          ...(dto.notes !== undefined
            ? { notes: dto.notes?.trim() || null }
            : {}),
          ...(dto.active != null ? { active: dto.active } : {}),
        },
      });
      await this.audit.create({
        actorId,
        action: "bed.updated",
        entityType: "Bed",
        entityId: id,
        oldValues: { code: bed.code, notes: bed.notes, active: bed.active },
        newValues: { ...dto },
      });
      return updated;
    } catch (err) {
      duplicate(err, "This ward already has a bed with that code");
    }
  }

  /** Housekeeping: CLEANING -> AVAILABLE, AVAILABLE <-> MAINTENANCE. */
  async setBedStatus(id: string, dto: SetBedStatusDto, actorId: string) {
    const bed = await this.prisma.bed.findFirst({
      where: { id, deletedAt: null },
    });
    if (!bed) throw new NotFoundException("Bed not found");
    if (bed.status === dto.status) return bed;
    if (bed.status === "OCCUPIED")
      throw new ConflictException(
        "Bed is occupied - it is freed automatically when the patient is discharged",
      );
    const result = await this.prisma.bed.updateMany({
      where: { id, status: bed.status },
      data: { status: dto.status },
    });
    if (!result.count)
      throw new ConflictException("Bed changed by another request - refresh");
    await this.audit.create({
      actorId,
      action: "bed.status_changed",
      entityType: "Bed",
      entityId: id,
      oldValues: { status: bed.status },
      newValues: { status: dto.status },
    });
    return this.prisma.bed.findUniqueOrThrow({ where: { id } });
  }
}
