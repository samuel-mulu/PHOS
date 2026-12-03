import {
  INPATIENT_ORDER_BLOCKED,
  isInpatientStatus,
} from "../encounters/encounter-state";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { BillingService } from "../billing/billing.service";
import { EncountersService } from "../encounters/encounters.service";
import { ClinicalMessagesService } from "../clinical-messages/clinical-messages.service";
import {
  ClinicalMessageAuthorSide,
  ClinicalMessageKind,
  LabOrderStatus,
  Role,
} from "../generated/prisma/client";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  CreateLabOrderDto,
  CreateLabTestDto,
  EnterLabResultsDto,
  SaveDoctorLabNotesDto,
  UpdateLabTestDto,
} from "./dto/laboratory.dto";
@Injectable()
export class LaboratoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly billing: BillingService,
    private readonly encounters: EncountersService,
    private readonly clinicalMessages: ClinicalMessagesService,
  ) {}
  async createOrder(
    consultationId: string,
    dto: CreateLabOrderDto,
    actorId: string,
    actorRole: Role = Role.DOCTOR,
  ) {
    const unique = [...new Set(dto.labTestIds)];
    const isElevated = actorRole === Role.ADMIN || actorRole === Role.CEO;
    const consultation = await this.prisma.consultation.findFirst({
      where: {
        id: consultationId,
        status: "DRAFT",
        deletedAt: null,
        ...(isElevated ? {} : { doctorId: actorId }),
      },
      include: { encounter: true },
    });
    if (!consultation)
      throw new ConflictException(
        "Lab orders require an active draft consultation you own",
      );
    if (isInpatientStatus(consultation.encounter.status))
      throw new ConflictException(INPATIENT_ORDER_BLOCKED);
    const doctorId = consultation.doctorId;
    const tests = await this.prisma.labTest.findMany({
      where: { id: { in: unique }, active: true, deletedAt: null },
    });
    if (tests.length !== unique.length)
      throw new BadRequestException(
        "One or more lab tests are invalid or inactive",
      );
    const billFirst = Boolean(dto.billFirst);
    const amountCents = tests.reduce((sum, test) => sum + test.priceCents, 0);
    const freeCents = billFirst ? (dto.freeCents ?? 0) : 0;
    if (freeCents > 0) {
      if (freeCents > amountCents)
        throw new BadRequestException("Free amount cannot exceed the lab total");
      if (!dto.freeReason || dto.freeReason.trim().length < 3)
        throw new BadRequestException("Give a reason for making it free");
    }
    if (billFirst && amountCents < 1)
      throw new BadRequestException(
        "Selected lab tests have no price - send to lab directly or set prices first",
      );

    const order = await this.prisma.$transaction(async (tx) => {
      const seq = await tx.$queryRaw<
        Array<{ nextval: bigint }>
      >`SELECT nextval('lab_order_number_seq')`;
      const created = await tx.labOrder.create({
        data: {
          orderNumber: `LAB-${new Date().getUTCFullYear()}-${seq[0].nextval.toString().padStart(6, "0")}`,
          consultationId,
          encounterId: consultation.encounterId,
          patientId: consultation.encounter.patientId,
          doctorId,
          priority: dto.priority,
          clinicalNotes: dto.clinicalNotes,
          items: {
            create: tests.map((test) => ({
              labTestId: test.id,
              priceCents: test.priceCents,
            })),
          },
        },
        include: { items: { include: { labTest: true } } },
      });

      if (!billFirst) {
        const now = new Date();
        await tx.encounter.update({
          where: { id: consultation.encounterId },
          data: { status: "WAITING_LAB" },
        });
        // Leave doctor queue while at lab so they reappear under "Lab results ready" after verify
        await tx.queueEntry.updateMany({
          where: {
            encounterId: consultation.encounterId,
            station: "DOCTOR",
            status: { notIn: ["COMPLETED", "CANCELLED"] },
          },
          data: { status: "COMPLETED", completedAt: now },
        });
        const openLab = await tx.queueEntry.findFirst({
          where: {
            encounterId: consultation.encounterId,
            station: "LAB",
            status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
          },
        });
        if (!openLab) {
          await tx.queueEntry.create({
            data: {
              encounterId: consultation.encounterId,
              station: "LAB",
              priority: created.priority,
            },
          });
        }
        await this.notifications.createForRoles(
          [Role.LAB_TECH, Role.LAB_SUPERVISOR],
          {
            type: "LAB_ORDER_CREATED",
            title: "New lab order",
            message: `Order ${created.orderNumber} is waiting`,
            entityType: "LabOrder",
            entityId: created.id,
          },
          tx,
        );
      }

      await this.audit.create(
        {
          actorId,
          action: billFirst ? "lab.order_created_bill_first" : "lab.order_created",
          entityType: "LabOrder",
          entityId: created.id,
        },
        tx,
      );

      if (dto.clinicalNotes?.trim()) {
        await this.clinicalMessages.createLinked(tx, {
          encounterId: consultation.encounterId,
          patientId: consultation.encounter.patientId,
          authorId: actorId,
          authorSide: ClinicalMessageAuthorSide.DOCTOR,
          kind: ClinicalMessageKind.LAB_ORDER,
          body: dto.clinicalNotes,
          labOrderId: created.id,
        });
      }

      return created;
    });

    if (!billFirst) return order;

    try {
      const panelNames = [
        ...new Set(
          tests
            .map((test) => test.category)
            .filter((category): category is string => Boolean(category)),
        ),
      ];
      const names =
        panelNames.length > 0
          ? panelNames.join(", ")
          : tests.map((test) => test.name).join(", ");
      const invoice = await this.billing.addChargeAndEnsurePayable(
        consultation.encounterId,
        `Lab order ${order.orderNumber}: ${names}`,
        amountCents,
        actorId,
        order.id,
      );
      if (freeCents > 0)
        await this.billing.addFreeRequest(
          invoice.id,
          freeCents,
          dto.freeReason ?? "",
          actorId,
        );
      await this.prisma.encounter.update({
        where: { id: consultation.encounterId },
        data: { paymentReturnStation: "LAB" },
      });
      await this.encounters.route(
        consultation.encounterId,
        "CASHIER",
        actorId,
      );
      return order;
    } catch (err) {
      await this.prisma.labOrder.update({
        where: { id: order.id },
        data: { status: "CANCELLED" },
      });
      throw err;
    }
  }
  listTests() {
    return this.prisma.labTest.findMany({
      where: { active: true, deletedAt: null },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
  }

  /** Admin catalog: active + inactive. */
  listAllTests() {
    return this.prisma.labTest.findMany({
      where: { deletedAt: null },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
  }

  async createTest(dto: CreateLabTestDto) {
    try {
      return await this.prisma.labTest.create({
        data: {
          code: dto.code.trim().toUpperCase(),
          name: dto.name.trim(),
          category: dto.category?.trim() || null,
          unit: dto.unit?.trim() || null,
          referenceRange: dto.referenceRange?.trim() || null,
          priceCents: dto.priceCents,
          sortOrder: dto.sortOrder ?? 500,
          active: dto.active ?? true,
        },
      });
    } catch (e: any) {
      if (e.code === "P2002")
        throw new ConflictException("Lab test code already exists");
      throw e;
    }
  }

  async updateTest(id: string, dto: UpdateLabTestDto) {
    const existing = await this.prisma.labTest.findFirst({
      where: { id, deletedAt: null },
    });
    if (!existing) throw new NotFoundException("Lab test not found");
    return this.prisma.labTest.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.category !== undefined
          ? { category: dto.category.trim() || null }
          : {}),
        ...(dto.unit !== undefined ? { unit: dto.unit.trim() || null } : {}),
        ...(dto.referenceRange !== undefined
          ? { referenceRange: dto.referenceRange.trim() || null }
          : {}),
        ...(dto.priceCents !== undefined ? { priceCents: dto.priceCents } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
      },
    });
  }

  async setTestActive(id: string, active: boolean) {
    const result = await this.prisma.labTest.updateMany({
      where: { id, deletedAt: null },
      data: { active },
    });
    if (!result.count) throw new NotFoundException("Lab test not found");
    return this.prisma.labTest.findUnique({ where: { id } });
  }
  listOrders(status?: LabOrderStatus, viewerRole?: Role) {
    const labStaff =
      viewerRole === Role.LAB_TECH || viewerRole === Role.LAB_SUPERVISOR;
    return this.prisma.labOrder.findMany({
      where: {
        status,
        ...(labStaff
          ? {
              NOT: {
                status: "ORDERED",
                encounter: {
                  status: "WAITING_PAYMENT",
                  paymentReturnStation: "LAB",
                },
              },
            }
          : {}),
      },
      include: {
        patient: true,
        doctor: { select: { id: true, firstName: true, lastName: true } },
        items: { include: { labTest: true, result: true } },
      },
      orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
    });
  }

  /**
   * Printable lab results for one patient (optional date range).
   * Includes RESULT_ENTERED + VERIFIED orders with full result payloads.
   */
  async listOrdersForPatient(patientId: string, from?: Date, to?: Date) {
    const patient = await this.prisma.patient.findFirst({
      where: { id: patientId, deletedAt: null },
    });
    if (!patient) throw new NotFoundException("Patient not found");

    const createdAt =
      from || to
        ? {
            ...(from ? { gte: from } : {}),
            ...(to ? { lte: to } : {}),
          }
        : undefined;

    const orders = await this.prisma.labOrder.findMany({
      where: {
        patientId,
        cancelledAt: null,
        status: { in: ["RESULT_ENTERED", "VERIFIED"] },
        ...(createdAt ? { createdAt } : {}),
      },
      include: {
        patient: true,
        doctor: { select: { id: true, firstName: true, lastName: true } },
        items: { include: { labTest: true, result: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return { patient, orders };
  }
  async findOrder(id: string, viewerRole?: Role) {
    const order = await this.prisma.labOrder.findUnique({
      where: { id },
      include: {
        patient: true,
        doctor: { select: { id: true, firstName: true, lastName: true } },
        items: { include: { labTest: true, result: true } },
      },
    });
    if (!order) throw new NotFoundException("Lab order not found");
    if (
      order.status !== "VERIFIED" &&
      viewerRole &&
      !(<Role[]>[
        Role.LAB_TECH,
        Role.LAB_SUPERVISOR,
        Role.ADMIN,
        Role.CEO,
      ]).includes(viewerRole)
    ) {
      return {
        ...order,
        items: order.items.map((item) => ({
          id: item.id,
          labOrderId: item.labOrderId,
          labTestId: item.labTestId,
          priceCents: item.priceCents,
          labTest: item.labTest,
        })),
      };
    }
    return order;
  }
  async receive(id: string, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.labOrder.findUnique({
        where: { id },
        include: {
          encounter: {
            select: { status: true, paymentReturnStation: true },
          },
        },
      });
      if (!order || order.status !== "ORDERED")
        throw new ConflictException("Only ordered tests can be marked received");
      if (
        order.encounter.status === "WAITING_PAYMENT" &&
        order.encounter.paymentReturnStation === "LAB"
      )
        throw new ConflictException(
          "Collect lab payment at cashier before receiving this order",
        );
      const updated = await tx.labOrder.update({
        where: { id },
        data: { status: "RECEIVED" },
      });
      await this.audit.create(
        {
          actorId,
          action: "lab.order_received",
          entityType: "LabOrder",
          entityId: id,
        },
        tx,
      );
      return updated;
    });
  }
  async enterResults(id: string, dto: EnterLabResultsDto, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.labOrder.findUnique({
        where: { id },
        include: { items: true },
      });
      if (
        !order ||
        !["RECEIVED", "PROCESSING", "RESULT_ENTERED"].includes(order.status)
      )
        throw new ConflictException(
          "Sample must be received at lab before entering results",
        );
      const allowed = new Set(order.items.map((item) => item.id));
      if (dto.results.some((result) => !allowed.has(result.labOrderItemId)))
        throw new BadRequestException(
          "Result contains item outside this order",
        );
      for (const result of dto.results)
        await tx.labResult.upsert({
          where: { labOrderItemId: result.labOrderItemId },
          create: { ...result, enteredById: actorId },
          update: {
            ...result,
            enteredById: actorId,
            enteredAt: new Date(),
            verifiedById: null,
            verifiedAt: null,
          },
        });
      const count = await tx.labResult.count({
        where: { labOrderItemId: { in: order.items.map((item) => item.id) } },
      });
      // Partial results are allowed: any recorded value unlocks send-to-doctor.
      await tx.labOrder.update({
        where: { id },
        data: {
          status: count > 0 ? "RESULT_ENTERED" : "PROCESSING",
        },
      });
      await this.audit.create(
        {
          actorId,
          action: "lab.results_entered",
          entityType: "LabOrder",
          entityId: id,
        },
        tx,
      );
      return tx.labOrder.findUniqueOrThrow({
        where: { id },
        include: { items: { include: { labTest: true, result: true } } },
      });
    });
  }
  async verify(id: string, supervisorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.labOrder.findUnique({
        where: { id },
        include: { items: { include: { result: true } } },
      });
      const enteredCount =
        order?.items.filter((item) => item.result).length ?? 0;
      if (
        !order ||
        !["RESULT_ENTERED", "PROCESSING"].includes(order.status) ||
        enteredCount < 1
      )
        throw new ConflictException(
          "At least one result must be entered before sending to the doctor",
        );
      const now = new Date();
      // Only verify rows that exist — missing tests stay blank / "Not added".
      await tx.labResult.updateMany({
        where: {
          labOrderItemId: {
            in: order.items
              .filter((item) => item.result)
              .map((item) => item.id),
          },
        },
        data: { verifiedById: supervisorId, verifiedAt: now },
      });
      const updated = await tx.labOrder.update({
        where: { id },
        data: { status: "VERIFIED" },
      });
      const visit = await tx.encounter.findUniqueOrThrow({
        where: { id: order.encounterId },
        select: { status: true },
      });
      // Ordered before admission, verified during the stay: results go to the
      // doctor (message + notification) but the ward owns the visit status.
      const inpatient = isInpatientStatus(visit.status);
      if (!inpatient) {
        await tx.encounter.update({
          where: { id: order.encounterId },
          data: { status: "WAITING_REVIEW" },
        });
        await tx.queueEntry.updateMany({
          where: {
            encounterId: order.encounterId,
            station: "LAB",
            status: { notIn: ["COMPLETED", "CANCELLED"] },
          },
          data: { status: "COMPLETED", completedAt: now },
        });
        // Complete other open clinical queues, then put patient back on doctor queue
        await tx.queueEntry.updateMany({
          where: {
            encounterId: order.encounterId,
            station: { not: "DOCTOR" },
            status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
          },
          data: { status: "COMPLETED", completedAt: now },
        });
        const encounter = await tx.encounter.findUniqueOrThrow({
          where: { id: order.encounterId },
          select: { assignedDoctorId: true, priority: true },
        });
        const doctorAssignee =
          order.doctorId ?? encounter.assignedDoctorId ?? null;
        // Keep encounter assigned to the ordering doctor for the return trip
        if (order.doctorId && encounter.assignedDoctorId !== order.doctorId) {
          await tx.encounter.update({
            where: { id: order.encounterId },
            data: { assignedDoctorId: order.doctorId },
          });
        }
        // Always start a fresh WAITING doctor entry so "Lab results ready" shows Call/Start
        await tx.queueEntry.updateMany({
          where: {
            encounterId: order.encounterId,
            station: "DOCTOR",
            status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
          },
          data: { status: "COMPLETED", completedAt: now },
        });
        await tx.queueEntry.create({
          data: {
            encounterId: order.encounterId,
            station: "DOCTOR",
            priority: order.priority,
            assignedToId: doctorAssignee,
          },
        });
      } else {
        await tx.queueEntry.updateMany({
          where: {
            encounterId: order.encounterId,
            station: "LAB",
            status: { notIn: ["COMPLETED", "CANCELLED"] },
          },
          data: { status: "COMPLETED", completedAt: now },
        });
      }
      await this.clinicalMessages.createLinked(tx, {
        encounterId: order.encounterId,
        patientId: order.patientId,
        authorId: supervisorId,
        authorSide: ClinicalMessageAuthorSide.LAB,
        kind: ClinicalMessageKind.LAB_RESULT,
        body: `Results verified for ${order.orderNumber} (${enteredCount} test${enteredCount === 1 ? "" : "s"}). Sent to doctor.`,
        labOrderId: order.id,
      });

      await this.notifications.createForUser(
        {
          recipientId: order.doctorId,
          type: "LAB_RESULT_VERIFIED",
          title: "Lab result ready - patient sent to you",
          message: `Order ${order.orderNumber} verified and returned to doctor queue for review`,
          entityType: "LabOrder",
          entityId: order.id,
        },
        tx,
      );
      await this.audit.create(
        {
          actorId: supervisorId,
          action: "lab.order_verified",
          entityType: "LabOrder",
          entityId: id,
        },
        tx,
      );
      return updated;
    });
  }

  async saveDoctorReviewNotes(
    id: string,
    dto: SaveDoctorLabNotesDto,
    actorId: string,
    actorRole: Role,
  ) {
    const order = await this.prisma.labOrder.findUnique({
      where: { id },
      include: {
        patient: true,
        doctor: { select: { id: true, firstName: true, lastName: true } },
        items: { include: { labTest: true, result: true } },
      },
    });
    if (!order) throw new NotFoundException("Lab order not found");
    if (order.status !== "VERIFIED")
      throw new ConflictException(
        "Doctor notes can only be saved after lab results are verified",
      );
    const elevated = actorRole === Role.ADMIN || actorRole === Role.CEO;
    if (!elevated && order.doctorId !== actorId)
      throw new ForbiddenException(
        "Only the ordering doctor can save review notes on this order",
      );

    const notes = dto.doctorReviewNotes.trim();
    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.labOrder.update({
        where: { id },
        data: {
          doctorReviewNotes: notes || null,
          doctorReviewedAt: notes ? new Date() : null,
        },
        include: {
          patient: true,
          doctor: { select: { id: true, firstName: true, lastName: true } },
          items: { include: { labTest: true, result: true } },
        },
      });
      if (notes) {
        await this.clinicalMessages.createLinked(tx, {
          encounterId: order.encounterId,
          patientId: order.patientId,
          authorId: actorId,
          authorSide: ClinicalMessageAuthorSide.DOCTOR,
          kind: ClinicalMessageKind.NOTE,
          body: notes,
          labOrderId: order.id,
        });
      }
      await this.audit.create(
        {
          actorId,
          action: "lab.doctor_notes_saved",
          entityType: "LabOrder",
          entityId: id,
        },
        tx,
      );
      return next;
    });
    return updated;
  }
}
