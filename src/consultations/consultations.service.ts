import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  AddDiagnosisDto,
  CorrectConsultationDto,
  SaveConsultationDto,
} from "./dto/consultation.dto";
import { Prisma } from "../generated/prisma/client";
import { invoiceDueNow } from "../common/domain/finance";

function consultationWriteData(dto: SaveConsultationDto): {
  chiefComplaint?: string;
  historyPresentIllness?: string;
  physicalExam?: string;
  assessment?: string;
  plan?: string;
  notes?: string;
  labNotes?: string;
  referralSheet?: Prisma.InputJsonValue;
  obstetricUsReport?: Prisma.InputJsonValue;
} {
  const { referralSheet, obstetricUsReport, ...rest } = dto;
  return {
    ...rest,
    ...(referralSheet !== undefined
      ? { referralSheet: referralSheet as Prisma.InputJsonValue }
      : {}),
    ...(obstetricUsReport !== undefined
      ? { obstetricUsReport: obstetricUsReport as Prisma.InputJsonValue }
      : {}),
  };
}

@Injectable()
export class ConsultationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}
  async findByEncounter(encounterId: string) {
    const item = await this.prisma.consultation.findFirst({
      where: { encounterId, deletedAt: null },
      include: {
        diagnoses: { where: { deletedAt: null } },
        encounter: { include: { patient: true, triage: true } },
      },
    });
    if (!item) throw new NotFoundException("Consultation not found");
    return item;
  }
  async save(encounterId: string, dto: SaveConsultationDto, doctorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const encounter = await tx.encounter.findFirst({
        where: {
          id: encounterId,
          status: {
            in: ["WAITING_DOCTOR", "IN_CONSULTATION", "WAITING_REVIEW"],
          },
          deletedAt: null,
        },
      });
      if (!encounter)
        throw new ConflictException("Encounter is not ready for consultation");
      const existing = await tx.consultation.findUnique({
        where: { encounterId },
      });
      if (existing?.status === "FINALIZED")
        throw new ConflictException(
          "Finalized consultation requires correction endpoint",
        );
      const writeData = consultationWriteData(dto);
      const item = await tx.consultation.upsert({
        where: { encounterId },
        create: { ...writeData, encounterId, doctorId },
        update: writeData,
      });
      if (
        encounter.status === "WAITING_DOCTOR" ||
        encounter.status === "WAITING_REVIEW"
      )
        await tx.encounter.update({
          where: { id: encounterId },
          data: {
            status: "IN_CONSULTATION",
            assignedDoctorId: encounter.assignedDoctorId ?? doctorId,
          },
        });
      else if (!encounter.assignedDoctorId) {
        await tx.encounter.update({
          where: { id: encounterId },
          data: { assignedDoctorId: doctorId },
        });
      }
      await tx.queueEntry.updateMany({
        where: {
          encounterId,
          station: "DOCTOR",
          status: { in: ["WAITING", "CALLED"] },
        },
        data: {
          status: "IN_SERVICE",
          serviceStartedAt: new Date(),
          assignedToId: doctorId,
        },
      });
      await this.audit.create(
        {
          actorId: doctorId,
          action: existing ? "consultation.updated" : "consultation.created",
          entityType: "Consultation",
          entityId: item.id,
        },
        tx,
      );
      return item;
    });
  }
  async addDiagnosis(
    consultationId: string,
    dto: AddDiagnosisDto,
    actorId: string,
  ) {
    const consultation = await this.prisma.consultation.findFirst({
      where: { id: consultationId, status: "DRAFT", deletedAt: null },
    });
    if (!consultation)
      throw new ConflictException(
        "Diagnosis can only be added to a draft consultation",
      );
    if (dto.isPrimary)
      await this.prisma.diagnosis.updateMany({
        where: { consultationId, isPrimary: true, deletedAt: null },
        data: { isPrimary: false },
      });
    const item = await this.prisma.diagnosis.create({
      data: { ...dto, consultationId, createdById: actorId },
    });
    await this.audit.create({
      actorId,
      action: "diagnosis.created",
      entityType: "Diagnosis",
      entityId: item.id,
    });
    return item;
  }
  async finalize(id: string, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const item = await tx.consultation.findFirst({
        where: { id, status: "DRAFT", deletedAt: null },
        include: { diagnoses: { where: { deletedAt: null } } },
      });
      if (!item)
        throw new ConflictException(
          "Only a draft consultation can be finalized",
        );
      const hasVisitNote = Boolean(
        item.physicalExam?.trim() ||
          item.notes?.trim() ||
          item.labNotes?.trim() ||
          item.assessment?.trim() ||
          item.plan?.trim() ||
          item.historyPresentIllness?.trim() ||
          item.diagnoses.length,
      );
      if (!hasVisitNote)
        throw new BadRequestException(
          "Enter visit notes (vitals, medical notes, lab notes, diagnosis, ultrasound, or prescription) before completing",
        );

      const invoice = await tx.invoice.findFirst({
        where: {
          encounterId: item.encounterId,
          status: { not: "VOID" },
        },
      });
      // Approved "pay later" debt and waived amounts do not block completion.
      // Inpatients run a bill that is settled at discharge, so signing the
      // admitting / ward note never waits for payment.
      const admission = await tx.admission.findUnique({
        where: { encounterId: item.encounterId },
        select: { status: true },
      });
      const inpatient =
        admission != null &&
        ["PENDING_BED", "ADMITTED", "DISCHARGE_PENDING"].includes(
          admission.status,
        );
      const unpaidCents = invoice ? invoiceDueNow(invoice) : 0;
      if (unpaidCents > 0 && !inpatient)
        throw new BadRequestException(
          "Patient has not paid. Collect payment at cashier (or approve pay later) before completing this visit.",
        );

      const updated = await tx.consultation.update({
        where: { id },
        data: { status: "FINALIZED", finalizedAt: new Date() },
      });
      if (inpatient) {
        // The stay owns the visit status (WAITING_ADMISSION / ADMITTED);
        // signing the note must not route or close it.
        await tx.queueEntry.updateMany({
          where: {
            encounterId: item.encounterId,
            station: "DOCTOR",
            status: { notIn: ["COMPLETED", "CANCELLED"] },
          },
          data: { status: "COMPLETED", completedAt: new Date() },
        });
        await this.audit.create(
          {
            actorId,
            action: "consultation.finalized",
            entityType: "Consultation",
            entityId: id,
            metadata: { inpatient: true },
          },
          tx,
        );
        return updated;
      }
      const [pendingLab, activePrescription] = await Promise.all([
        tx.labOrder.count({
          where: {
            consultationId: id,
            status: { notIn: ["VERIFIED", "CANCELLED"] },
          },
        }),
        tx.prescription.count({
          where: {
            consultationId: id,
            status: { in: ["ACTIVE", "PARTIAL"] },
          },
        }),
      ]);
      const nextStatus = pendingLab
        ? "WAITING_LAB"
        : activePrescription
          ? "WAITING_PHARMACY"
          : "COMPLETED";
      await tx.encounter.update({
        where: { id: item.encounterId },
        data: {
          status: nextStatus,
          ...(nextStatus === "COMPLETED"
            ? { closedAt: new Date(), paymentReturnStation: null }
            : {}),
        },
      });
      await tx.queueEntry.updateMany({
        where: {
          encounterId: item.encounterId,
          station: "DOCTOR",
          status: { notIn: ["COMPLETED", "CANCELLED"] },
        },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      // Already paid - never leave (or re-open) a cashier waiting row.
      await tx.queueEntry.updateMany({
        where: {
          encounterId: item.encounterId,
          station: "CASHIER",
          status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
        },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      if (nextStatus === "WAITING_PHARMACY") {
        const openPharmacy = await tx.queueEntry.findFirst({
          where: {
            encounterId: item.encounterId,
            station: "PHARMACY",
            status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
          },
        });
        if (!openPharmacy) {
          const enc = await tx.encounter.findUniqueOrThrow({
            where: { id: item.encounterId },
          });
          await tx.queueEntry.create({
            data: {
              encounterId: item.encounterId,
              station: "PHARMACY",
              priority: enc.priority,
            },
          });
        }
      }
      if (nextStatus === "WAITING_LAB") {
        const openLab = await tx.queueEntry.findFirst({
          where: {
            encounterId: item.encounterId,
            station: "LAB",
            status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
          },
        });
        if (!openLab) {
          const enc = await tx.encounter.findUniqueOrThrow({
            where: { id: item.encounterId },
          });
          await tx.queueEntry.create({
            data: {
              encounterId: item.encounterId,
              station: "LAB",
              priority: enc.priority,
            },
          });
        }
      }
      await this.audit.create(
        {
          actorId,
          action: "consultation.finalized",
          entityType: "Consultation",
          entityId: id,
        },
        tx,
      );
      return updated;
    });
  }
  async correct(id: string, dto: CorrectConsultationDto, actorId: string) {
    const old = await this.prisma.consultation.findFirst({
      where: {
        id,
        status: { in: ["FINALIZED", "CORRECTED"] },
        deletedAt: null,
      },
    });
    if (!old)
      throw new ConflictException(
        "Only a finalized consultation can be corrected",
      );
    const { correctionReason, ...changes } = dto;
    const writeData = consultationWriteData(changes);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.consultation.update({
        where: { id },
        data: {
          ...writeData,
          correctionReason,
          status: "CORRECTED",
        },
      });
      await this.audit.create(
        {
          actorId,
          action: "consultation.corrected",
          entityType: "Consultation",
          entityId: id,
          oldValues: old,
          newValues: updated,
          metadata: { reason: correctionReason },
        },
        tx,
      );
      return updated;
    });
  }
}
