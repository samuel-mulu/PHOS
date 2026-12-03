import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { BillingService } from "../billing/billing.service";
import { DESK_NOTIFY_ROLES } from "../common/constants/desk-roles";
import { invoiceBalance, invoiceDueNow } from "../common/domain/finance";
import { closeVisitTx } from "../encounters/close-visit";
import { EncountersService } from "../encounters/encounters.service";
import {
  AdmissionStatus,
  InvoiceItemType,
  Prisma,
  Role,
} from "../generated/prisma/client";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { lengthOfStayDays } from "./bed-days";
import {
  AddInpatientChargeDto,
  AssignBedDto,
  CancelAdmissionDto,
  CreateObservationDto,
  DischargeOrderDto,
  OrderAdmissionDto,
} from "./dto/admission.dto";
import { InpatientBillingService } from "./inpatient-billing.service";

type Actor = { id: string; role: Role };

/** Stay is open (patient owns a bed or is waiting for one). */
export const OPEN_ADMISSION: AdmissionStatus[] = [
  "PENDING_BED",
  "ADMITTED",
  "DISCHARGE_PENDING",
];
/** Patient is physically in a bed: charges and vitals allowed. */
const IN_BED: AdmissionStatus[] = ["ADMITTED", "DISCHARGE_PENDING"];
/** Encounter statuses from which a doctor can order admission. */
const ADMIT_FROM = ["WAITING_DOCTOR", "IN_CONSULTATION", "WAITING_REVIEW"];

const userName = {
  select: { id: true, firstName: true, lastName: true },
} as const;
const patientSelect = {
  select: {
    id: true,
    patientNumber: true,
    firstName: true,
    middleName: true,
    lastName: true,
    sex: true,
    dateOfBirth: true,
    phone: true,
    allergies: true,
  },
} as const;
const invoiceMoney = {
  select: {
    id: true,
    invoiceNumber: true,
    status: true,
    totalCents: true,
    paidCents: true,
    waivedCents: true,
    deferredCents: true,
  },
} as const;

const listInclude = {
  patient: patientSelect,
  ward: { select: { id: true, code: true, name: true, dailyRateCents: true } },
  requestedWard: { select: { id: true, code: true, name: true } },
  bed: { select: { id: true, code: true, status: true } },
  attendingDoctor: userName,
  orderedBy: userName,
  encounter: {
    select: {
      id: true,
      encounterNumber: true,
      visitNumber: true,
      status: true,
      invoice: invoiceMoney,
    },
  },
} satisfies Prisma.AdmissionInclude;

type MoneyInvoice = {
  totalCents: number;
  paidCents: number;
  waivedCents: number;
  deferredCents: number;
} | null;

function billSnapshot(invoice: MoneyInvoice) {
  if (!invoice)
    return { totalCents: 0, paidCents: 0, balanceCents: 0, dueNowCents: 0 };
  return {
    totalCents: invoice.totalCents,
    paidCents: invoice.paidCents,
    balanceCents: invoiceBalance(invoice),
    dueNowCents: invoiceDueNow(invoice),
  };
}

function etb(cents: number) {
  return `${(cents / 100).toFixed(2)} ETB`;
}

function patientName(p: { firstName: string; lastName: string }) {
  return `${p.firstName} ${p.lastName}`;
}

@Injectable()
export class AdmissionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly encounters: EncountersService,
    private readonly billing: BillingService,
    private readonly inpatientBilling: InpatientBillingService,
  ) {}

  // ---------------------------------------------------------------- queries

  async list(filter: {
    status?: string;
    wardId?: string;
    bedId?: string;
    patientId?: string;
  }) {
    const statuses = filter.status
      ? (filter.status
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean) as AdmissionStatus[])
      : OPEN_ADMISSION;
    const rows = await this.prisma.admission.findMany({
      where: {
        status: { in: statuses },
        ...(filter.wardId ? { wardId: filter.wardId } : {}),
        ...(filter.bedId ? { bedId: filter.bedId } : {}),
        ...(filter.patientId ? { patientId: filter.patientId } : {}),
      },
      orderBy: [{ orderedAt: "desc" }],
      take: 300,
      include: listInclude,
    });
    const now = new Date();
    return rows.map((row) => ({
      ...row,
      lengthOfStayDays: row.admittedAt
        ? lengthOfStayDays(row.admittedAt, row.dischargedAt ?? now)
        : 0,
      bill: billSnapshot(row.encounter.invoice),
    }));
  }

  async findOne(id: string) {
    const row = await this.prisma.admission.findUnique({
      where: { id },
      include: {
        ...listInclude,
        admittedBy: userName,
        dischargeOrderedBy: userName,
        dischargedBy: userName,
        encounter: {
          select: {
            id: true,
            encounterNumber: true,
            visitNumber: true,
            status: true,
            startedAt: true,
            department: { select: { id: true, name: true } },
            consultation: {
              select: {
                id: true,
                status: true,
                chiefComplaint: true,
                assessment: true,
                plan: true,
                diagnoses: {
                  where: { deletedAt: null },
                  select: {
                    id: true,
                    label: true,
                    code: true,
                    type: true,
                    isPrimary: true,
                  },
                },
              },
            },
            invoice: invoiceMoney,
          },
        },
        observations: {
          orderBy: { recordedAt: "desc" },
          take: 1,
          include: { recordedBy: userName },
        },
      },
    });
    if (!row) throw new NotFoundException("Admission not found");
    const now = new Date();
    return {
      ...row,
      latestObservation: row.observations[0] ?? null,
      observations: undefined,
      lengthOfStayDays: row.admittedAt
        ? lengthOfStayDays(row.admittedAt, row.dischargedAt ?? now)
        : 0,
      bill: billSnapshot(row.encounter.invoice),
    };
  }

  private async load(id: string) {
    const admission = await this.prisma.admission.findUnique({
      where: { id },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        ward: { select: { id: true, name: true } },
        bed: { select: { id: true, code: true } },
      },
    });
    if (!admission) throw new NotFoundException("Admission not found");
    return admission;
  }

  // ------------------------------------------------------- 1. order (doctor)

  async order(encounterId: string, dto: OrderAdmissionDto, actor: Actor) {
    const elevated = actor.role === Role.ADMIN || actor.role === Role.CEO;
    const encounter = await this.prisma.encounter.findFirst({
      where: { id: encounterId, deletedAt: null },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        consultation: { select: { id: true, doctorId: true } },
        admission: true,
      },
    });
    if (!encounter) throw new NotFoundException("Encounter not found");
    if (!ADMIT_FROM.includes(encounter.status))
      throw new ConflictException(
        encounter.status === "WAITING_ADMISSION" ||
          encounter.status === "ADMITTED"
          ? "Patient is already admitted or waiting for a bed"
          : "Admission can only be ordered while the patient is with the doctor",
      );
    if (!encounter.consultation)
      throw new ConflictException(
        "Start the consultation before ordering admission",
      );
    if (!elevated && encounter.consultation.doctorId !== actor.id)
      throw new ForbiddenException(
        "Only the consulting doctor can order admission for this visit",
      );
    if (encounter.admission && encounter.admission.status !== "CANCELLED")
      throw new ConflictException("This visit already has an admission");

    const otherStay = await this.prisma.admission.findFirst({
      where: {
        patientId: encounter.patientId,
        status: { in: OPEN_ADMISSION },
        encounterId: { not: encounterId },
      },
      select: { admissionNumber: true },
    });
    if (otherStay)
      throw new ConflictException(
        `Patient already has an open admission (${otherStay.admissionNumber})`,
      );

    if (dto.requestedWardId) {
      const ward = await this.prisma.ward.findFirst({
        where: { id: dto.requestedWardId, active: true, deletedAt: null },
      });
      if (!ward) throw new BadRequestException("Requested ward is not active");
    }

    const admitReason = dto.admitReason.trim();
    const admittingDiagnosis = dto.admittingDiagnosis?.trim() || null;

    const admission = await this.prisma.$transaction(async (tx) => {
      const data = {
        status: "PENDING_BED" as const,
        orderedById: actor.id,
        orderedAt: new Date(),
        admitReason,
        admittingDiagnosis,
        requestedWardId: dto.requestedWardId ?? null,
        attendingDoctorId: encounter.consultation!.doctorId,
        cancelReason: null,
      };
      // A cancelled order on this visit is reused (one admission per visit).
      const row = encounter.admission
        ? await tx.admission.update({
            where: { id: encounter.admission.id },
            data,
          })
        : await tx.admission.create({
            data: {
              ...data,
              admissionNumber: await this.nextNumber(tx),
              encounterId,
              patientId: encounter.patientId,
            },
          });
      await this.encounters.transition(
        encounterId,
        "WAITING_ADMISSION",
        actor.id,
        tx,
      );
      // Leaves every OPD queue (doctor, cashier...) - the ward takes over.
      await tx.queueEntry.updateMany({
        where: {
          encounterId,
          status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
        },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      await this.audit.create(
        {
          actorId: actor.id,
          action: "admission.ordered",
          entityType: "Admission",
          entityId: row.id,
          newValues: {
            encounterId,
            admitReason,
            admittingDiagnosis,
            requestedWardId: dto.requestedWardId ?? null,
          },
        },
        tx,
      );
      await this.notifications.createForRoles(
        [Role.NURSE, ...DESK_NOTIFY_ROLES],
        {
          type: "ADMISSION_ORDERED",
          title: "Admission ordered - assign a bed",
          message: `${patientName(encounter.patient)} (${row.admissionNumber}): ${admitReason}`,
          entityType: "Admission",
          entityId: row.id,
        },
        tx,
      );
      return row;
    });
    return this.findOne(admission.id);
  }

  private async nextNumber(tx: Prisma.TransactionClient) {
    const seq = await tx.$queryRaw<
      Array<{ nextval: bigint }>
    >`SELECT nextval('admission_number_seq')`;
    return `ADM-${new Date().getUTCFullYear()}-${seq[0].nextval
      .toString()
      .padStart(6, "0")}`;
  }

  // ------------------------------------------------- 2. assign bed (nurse)

  async assignBed(id: string, dto: AssignBedDto, actor: Actor) {
    const admission = await this.load(id);
    if (admission.status !== "PENDING_BED")
      throw new ConflictException("This admission already has a bed");
    const bed = await this.prisma.bed.findFirst({
      where: {
        id: dto.bedId,
        active: true,
        deletedAt: null,
        ward: { active: true, deletedAt: null },
      },
      include: { ward: { select: { id: true, name: true } } },
    });
    if (!bed) throw new BadRequestException("Bed not found or not in service");

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Optimistic claim: only one request can turn this bed OCCUPIED.
      const claimed = await tx.bed.updateMany({
        where: { id: bed.id, status: "AVAILABLE" },
        data: { status: "OCCUPIED" },
      });
      if (!claimed.count)
        throw new ConflictException(
          `${bed.ward.name} Bed ${bed.code} is no longer free - pick another bed`,
        );
      const moved = await tx.admission.updateMany({
        where: { id, status: "PENDING_BED" },
        data: {
          status: "ADMITTED",
          wardId: bed.wardId,
          bedId: bed.id,
          admittedById: actor.id,
          admittedAt: now,
        },
      });
      if (!moved.count)
        throw new ConflictException("Admission changed by another request");
      await this.encounters.transition(
        admission.encounterId,
        "ADMITTED",
        actor.id,
        tx,
      );
      await this.audit.create(
        {
          actorId: actor.id,
          action: "admission.bed_assigned",
          entityType: "Admission",
          entityId: id,
          newValues: {
            wardId: bed.wardId,
            bedId: bed.id,
            admittedAt: now.toISOString(),
          },
        },
        tx,
      );
      await this.notifications.createForUser(
        {
          recipientId: admission.attendingDoctorId,
          type: "PATIENT_ADMITTED",
          title: "Patient admitted",
          message: `${patientName(admission.patient)} is in ${bed.ward.name}, Bed ${bed.code}`,
          entityType: "Admission",
          entityId: id,
        },
        tx,
      );
    });
    // Day 1 goes on the running bill right away.
    await this.inpatientBilling.syncBedDays(id, actor.id);
    return this.findOne(id);
  }

  async cancel(id: string, dto: CancelAdmissionDto, actor: Actor) {
    const admission = await this.load(id);
    if (admission.status !== "PENDING_BED")
      throw new ConflictException(
        "Only an admission still waiting for a bed can be cancelled - discharge an admitted patient instead",
      );
    const reason = dto.reason.trim();
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.admission.updateMany({
        where: { id, status: "PENDING_BED" },
        data: { status: "CANCELLED", cancelReason: reason },
      });
      if (!moved.count)
        throw new ConflictException("Admission changed by another request");
      await this.encounters.transition(
        admission.encounterId,
        "WAITING_DOCTOR",
        actor.id,
        tx,
      );
      // Back to the doctor's queue to decide the next step.
      const encounter = await tx.encounter.findUniqueOrThrow({
        where: { id: admission.encounterId },
        select: { priority: true },
      });
      await tx.queueEntry.create({
        data: {
          encounterId: admission.encounterId,
          station: "DOCTOR",
          priority: encounter.priority,
          assignedToId: admission.attendingDoctorId,
        },
      });
      await this.audit.create(
        {
          actorId: actor.id,
          action: "admission.cancelled",
          entityType: "Admission",
          entityId: id,
          metadata: { reason },
        },
        tx,
      );
      await this.notifications.createForUser(
        {
          recipientId: admission.attendingDoctorId,
          type: "SYSTEM",
          title: "Admission cancelled",
          message: `${patientName(admission.patient)} returned to your queue: ${reason}`,
          entityType: "Admission",
          entityId: id,
        },
        tx,
      );
    });
    return this.findOne(id);
  }

  // ------------------------------------------------- 3. stay: vitals, charges

  async observations(id: string) {
    await this.load(id);
    return this.prisma.inpatientObservation.findMany({
      where: { admissionId: id },
      orderBy: { recordedAt: "desc" },
      take: 500,
      include: { recordedBy: userName },
    });
  }

  async addObservation(id: string, dto: CreateObservationDto, actor: Actor) {
    const admission = await this.load(id);
    if (!IN_BED.includes(admission.status))
      throw new ConflictException(
        "Vitals can only be recorded while the patient is in a bed",
      );
    const values = Object.entries(dto).filter(
      ([key, value]) => key !== "note" && value != null,
    );
    if (values.length === 0 && !dto.note?.trim())
      throw new BadRequestException("Enter at least one vital sign or a note");
    const row = await this.prisma.inpatientObservation.create({
      data: {
        admissionId: id,
        recordedById: actor.id,
        temperatureC: dto.temperatureC,
        pulse: dto.pulse,
        respiratoryRate: dto.respiratoryRate,
        bpSystolic: dto.bpSystolic,
        bpDiastolic: dto.bpDiastolic,
        spo2: dto.spo2,
        painScore: dto.painScore,
        intakeMl: dto.intakeMl,
        outputMl: dto.outputMl,
        note: dto.note?.trim() || null,
      },
      include: { recordedBy: userName },
    });
    await this.audit.create({
      actorId: actor.id,
      action: "admission.observation_recorded",
      entityType: "Admission",
      entityId: id,
      metadata: { observationId: row.id },
    });
    return row;
  }

  /** Add a service to the running bill. Never sends the patient to the cashier. */
  async addCharge(id: string, dto: AddInpatientChargeDto, actor: Actor) {
    const admission = await this.load(id);
    if (!IN_BED.includes(admission.status))
      throw new ConflictException(
        "Charges can only be added while the patient is admitted",
      );
    const quantity = dto.quantity ?? 1;
    let line: {
      type: InvoiceItemType;
      description: string;
      unitPriceCents: number;
      sourceId?: string;
    };
    if (dto.serviceId) {
      const service = await this.prisma.service.findFirst({
        where: { id: dto.serviceId, active: true, deletedAt: null },
      });
      if (!service) throw new BadRequestException("Service is not active");
      if (service.priceCents < 1)
        throw new BadRequestException(
          "This service has no price - set a price or add a custom line",
        );
      line = {
        type: "PROCEDURE",
        description: service.name,
        unitPriceCents: service.priceCents,
        sourceId: service.id,
      };
    } else {
      line = {
        type: "OTHER",
        description: dto.description!.trim(),
        unitPriceCents: dto.unitPriceCents!,
      };
    }
    await this.billing.addLinesAndEnsurePayable(
      admission.encounterId,
      [{ ...line, quantity }],
      actor.id,
    );
    await this.audit.create({
      actorId: actor.id,
      action: "admission.charge_added",
      entityType: "Admission",
      entityId: id,
      newValues: {
        description: line.description,
        quantity,
        unitPriceCents: line.unitPriceCents,
      },
    });
    return this.bill(id);
  }

  /** Running bill: posts any due bed days, then returns invoice + summary. */
  async bill(id: string) {
    const admission = await this.load(id);
    if (IN_BED.includes(admission.status))
      await this.inpatientBilling.syncBedDays(id);
    const invoice = await this.prisma.invoice.findUnique({
      where: { encounterId: admission.encounterId },
      include: {
        items: { orderBy: { id: "asc" } },
        payments: {
          orderBy: { createdAt: "asc" },
          include: { refunds: true, recordedBy: userName },
        },
        adjustments: {
          orderBy: { createdAt: "asc" },
          include: { recordedBy: userName },
        },
      },
    });
    const groups = new Map<
      InvoiceItemType,
      {
        type: InvoiceItemType;
        count: number;
        quantity: number;
        totalCents: number;
      }
    >();
    for (const item of invoice?.items ?? []) {
      const g = groups.get(item.type) ?? {
        type: item.type,
        count: 0,
        quantity: 0,
        totalCents: 0,
      };
      g.count += 1;
      g.quantity += item.quantity;
      g.totalCents += item.totalCents;
      groups.set(item.type, g);
    }
    const bedItems = (invoice?.items ?? []).filter((i) => i.type === "BED");
    return {
      admissionId: id,
      status: admission.status,
      invoice: invoice
        ? {
            ...invoice,
            // Stable display order: bed days by day number, then the rest.
            items: [
              ...bedItems,
              ...invoice.items.filter((i) => i.type !== "BED"),
            ],
          }
        : null,
      summary: {
        ...billSnapshot(invoice),
        waivedCents: invoice?.waivedCents ?? 0,
        deferredCents: invoice?.deferredCents ?? 0,
        discountCents: invoice?.discountCents ?? 0,
        bedDays: bedItems.length,
        bedChargesCents: bedItems.reduce((s, i) => s + i.totalCents, 0),
        byType: [...groups.values()],
      },
      lengthOfStayDays: admission.admittedAt
        ? lengthOfStayDays(
            admission.admittedAt,
            admission.dischargedAt ??
              admission.dischargeOrderedAt ??
              new Date(),
          )
        : 0,
    };
  }

  // ------------------------------------------------------------ 4. discharge

  async orderDischarge(id: string, dto: DischargeOrderDto, actor: Actor) {
    const admission = await this.load(id);
    if (admission.status !== "ADMITTED")
      throw new ConflictException(
        admission.status === "DISCHARGE_PENDING"
          ? "Discharge is already ordered"
          : "Only an admitted patient can be discharged",
      );
    // Post bed days up to this moment before the stay's charges are frozen.
    await this.inpatientBilling.syncBedDays(id, actor.id);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.admission.updateMany({
        where: { id, status: "ADMITTED" },
        data: {
          status: "DISCHARGE_PENDING",
          dischargeOrderedById: actor.id,
          dischargeOrderedAt: now,
          dischargeType: dto.dischargeType,
          dischargeDiagnosis: dto.dischargeDiagnosis.trim(),
          dischargeSummary: dto.dischargeSummary.trim(),
          conditionAtDischarge: dto.conditionAtDischarge?.trim() || null,
          dischargeInstructions: dto.dischargeInstructions?.trim() || null,
          followUpPlan: dto.followUpPlan?.trim() || null,
        },
      });
      if (!moved.count)
        throw new ConflictException("Admission changed by another request");
      await this.audit.create(
        {
          actorId: actor.id,
          action: "admission.discharge_ordered",
          entityType: "Admission",
          entityId: id,
          newValues: { dischargeType: dto.dischargeType },
        },
        tx,
      );
      await this.notifications.createForRoles(
        [Role.NURSE, ...DESK_NOTIFY_ROLES],
        {
          type: "DISCHARGE_ORDERED",
          title: "Discharge ordered - settle the bill",
          message: `${patientName(admission.patient)} (${admission.ward?.name ?? "ward"}, Bed ${admission.bed?.code ?? "-"}) is ready to settle and go home`,
          entityType: "Admission",
          entityId: id,
        },
        tx,
      );
    });
    // Catch any day that started between the sync above and the order time.
    await this.inpatientBilling.syncBedDays(id, actor.id);
    return this.findOne(id);
  }

  async revokeDischarge(id: string, actor: Actor) {
    const admission = await this.load(id);
    if (admission.status !== "DISCHARGE_PENDING")
      throw new ConflictException("There is no pending discharge to revoke");
    const moved = await this.prisma.admission.updateMany({
      where: { id, status: "DISCHARGE_PENDING" },
      data: {
        status: "ADMITTED",
        dischargeOrderedById: null,
        dischargeOrderedAt: null,
      },
    });
    if (!moved.count)
      throw new ConflictException("Admission changed by another request");
    await this.audit.create({
      actorId: actor.id,
      action: "admission.discharge_revoked",
      entityType: "Admission",
      entityId: id,
    });
    // Bed days for the time spent waiting resume on the bill.
    await this.inpatientBilling.syncBedDays(id, actor.id);
    return this.findOne(id);
  }

  /** Patient leaves: bill must have nothing due now (paid / pay later / waived). */
  async completeDischarge(id: string, actor: Actor) {
    const admission = await this.load(id);
    if (admission.status !== "DISCHARGE_PENDING")
      throw new ConflictException(
        admission.status === "ADMITTED"
          ? "The doctor has not ordered discharge yet"
          : "This admission is not waiting for discharge",
      );
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUnique({
        where: { encounterId: admission.encounterId },
      });
      const due =
        invoice && invoice.status !== "VOID" ? invoiceDueNow(invoice) : 0;
      if (due > 0)
        throw new ConflictException(
          `Bill still has ${etb(due)} due. Collect payment, approve pay later, or waive at the cashier before discharge.`,
        );
      const moved = await tx.admission.updateMany({
        where: { id, status: "DISCHARGE_PENDING" },
        data: {
          status: "DISCHARGED",
          dischargedById: actor.id,
          dischargedAt: now,
        },
      });
      if (!moved.count)
        throw new ConflictException("Admission changed by another request");
      if (admission.bedId)
        await tx.bed.updateMany({
          where: { id: admission.bedId, status: "OCCUPIED" },
          data: { status: "CLEANING" },
        });
      await closeVisitTx(tx, admission.encounterId, now);
      await this.audit.create(
        {
          actorId: actor.id,
          action: "admission.discharged",
          entityType: "Admission",
          entityId: id,
          metadata: {
            encounterId: admission.encounterId,
            bedId: admission.bedId,
            owedCents: invoice ? invoiceBalance(invoice) : 0,
          },
        },
        tx,
      );
      await this.notifications.createForUser(
        {
          recipientId: admission.attendingDoctorId,
          type: "PATIENT_DISCHARGED",
          title: "Patient discharged",
          message: `${patientName(admission.patient)} left ${admission.ward?.name ?? "the ward"}. Bed ${admission.bed?.code ?? ""} is being cleaned.`,
          entityType: "Admission",
          entityId: id,
        },
        tx,
      );
    });
    return this.findOne(id);
  }
}
