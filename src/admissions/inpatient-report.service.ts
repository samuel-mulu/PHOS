import { Injectable } from "@nestjs/common";
import { invoiceBalance } from "../common/domain/finance";
import { DischargeType, InvoiceItemType } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { lengthOfStayDays } from "./bed-days";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Inpatient finance + activity report for a period:
 * admissions, discharges, LOS, occupancy, billed by type, collected, owed.
 */
@Injectable()
export class InpatientReportService {
  constructor(private readonly prisma: PrismaService) {}

  async report(from: Date, to: Date) {
    const now = new Date();
    const end = to > now ? now : to;
    const [rows, beds] = await Promise.all([
      // Any stay that overlaps the period (admitted before `to`, not gone before `from`).
      this.prisma.admission.findMany({
        where: {
          admittedAt: { not: null, lte: to },
          OR: [{ dischargedAt: null }, { dischargedAt: { gte: from } }],
          status: { not: "CANCELLED" },
        },
        orderBy: { admittedAt: "asc" },
        take: 5_000,
        include: {
          patient: {
            select: {
              id: true,
              patientNumber: true,
              firstName: true,
              middleName: true,
              lastName: true,
              sex: true,
            },
          },
          ward: { select: { id: true, code: true, name: true } },
          bed: { select: { code: true } },
          attendingDoctor: { select: { firstName: true, lastName: true } },
          encounter: {
            select: {
              invoice: {
                select: {
                  id: true,
                  invoiceNumber: true,
                  totalCents: true,
                  paidCents: true,
                  waivedCents: true,
                  deferredCents: true,
                  status: true,
                  items: { select: { type: true, totalCents: true } },
                  payments: {
                    where: { createdAt: { gte: from, lte: to } },
                    select: { amountCents: true, refundedCents: true },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.bed.count({
        where: {
          active: true,
          deletedAt: null,
          ward: { active: true, deletedAt: null },
        },
      }),
    ]);

    const inPeriod = (d: Date | null) => d != null && d >= from && d <= to;
    const byDischargeType = new Map<DischargeType, number>();
    const byType = new Map<InvoiceItemType, number>();
    const sex = { admitted: { M: 0, F: 0 }, discharged: { M: 0, F: 0 } };
    let admitted = 0;
    let discharged = 0;
    let deaths = 0;
    let losDaysSum = 0;
    let occupiedBedMs = 0;
    let billed = 0;
    let collected = 0;
    let outstanding = 0;
    let deferred = 0;
    let waived = 0;

    const out = rows.map((row) => {
      const invoice = row.encounter.invoice;
      const sexKey = row.patient.sex === "FEMALE" ? "F" : "M"; // same rule as HMIS
      if (inPeriod(row.admittedAt)) {
        admitted += 1;
        sex.admitted[sexKey] += 1;
      }
      if (inPeriod(row.dischargedAt)) {
        discharged += 1;
        sex.discharged[sexKey] += 1;
        if (row.dischargeType) {
          byDischargeType.set(
            row.dischargeType,
            (byDischargeType.get(row.dischargeType) ?? 0) + 1,
          );
          if (row.dischargeType === "DIED") deaths += 1;
        }
        losDaysSum += lengthOfStayDays(row.admittedAt!, row.dischargedAt!);
      }
      // Occupied bed time that falls inside the period.
      const occStart = Math.max(row.admittedAt!.getTime(), from.getTime());
      const occEnd = Math.min(
        (row.dischargedAt ?? now).getTime(),
        end.getTime(),
      );
      if (occEnd > occStart) occupiedBedMs += occEnd - occStart;

      const totalCents = invoice?.totalCents ?? 0;
      const paidInPeriod = (invoice?.payments ?? []).reduce(
        (s, p) => s + p.amountCents - p.refundedCents,
        0,
      );
      const balance =
        invoice && invoice.status !== "VOID" ? invoiceBalance(invoice) : 0;
      billed += totalCents;
      collected += paidInPeriod;
      outstanding += balance;
      deferred += Math.min(invoice?.deferredCents ?? 0, balance);
      waived += invoice?.waivedCents ?? 0;
      for (const item of invoice?.items ?? [])
        byType.set(item.type, (byType.get(item.type) ?? 0) + item.totalCents);

      return {
        admissionId: row.id,
        admissionNumber: row.admissionNumber,
        status: row.status,
        patient: row.patient,
        ward: row.ward,
        bedCode: row.bed?.code ?? null,
        doctor: row.attendingDoctor,
        admittedAt: row.admittedAt,
        dischargedAt: row.dischargedAt,
        dischargeType: row.dischargeType,
        lengthOfStayDays: lengthOfStayDays(
          row.admittedAt!,
          row.dischargedAt ?? now,
        ),
        invoiceNumber: invoice?.invoiceNumber ?? null,
        totalCents,
        paidCents: invoice?.paidCents ?? 0,
        paidInPeriodCents: paidInPeriod,
        waivedCents: invoice?.waivedCents ?? 0,
        balanceCents: balance,
      };
    });

    const periodDays = Math.max(1, (end.getTime() - from.getTime()) / DAY_MS);
    const availableBedDays = beds * periodDays;
    const occupiedBedDays = occupiedBedMs / DAY_MS;

    return {
      period: { from, to },
      totals: {
        admissions: admitted,
        discharges: discharged,
        deaths,
        currentlyAdmitted: rows.filter((r) =>
          ["ADMITTED", "DISCHARGE_PENDING"].includes(r.status),
        ).length,
        averageLengthOfStayDays: discharged
          ? Math.round((losDaysSum / discharged) * 10) / 10
          : 0,
        beds,
        occupiedBedDays: Math.round(occupiedBedDays * 10) / 10,
        occupancyPercent: availableBedDays
          ? Math.round((occupiedBedDays / availableBedDays) * 1000) / 10
          : 0,
        billedCents: billed,
        collectedCents: collected,
        outstandingCents: outstanding,
        payLaterCents: deferred,
        waivedCents: waived,
        bySex: sex,
        byDischargeType: [...byDischargeType.entries()].map(
          ([type, count]) => ({
            type,
            count,
          }),
        ),
        billedByType: [...byType.entries()].map(([type, totalCents]) => ({
          type,
          totalCents,
        })),
      },
      rows: out,
    };
  }
}
