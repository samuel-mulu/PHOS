import {
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { BillingService, ChargeLine } from "../billing/billing.service";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import {
  bedDayFromSourceId,
  bedDayPrefix,
  bedDaySourceId,
  countBedDays,
  missingBedDays,
} from "./bed-days";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Posts inpatient bed-day charges onto the admission's running invoice.
 * Idempotent: each day has a unique source id (guarded by a DB index), so it
 * is safe to call on every bill view, at discharge order, and on a timer.
 */
@Injectable()
export class InpatientBillingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InpatientBillingService.name);
  private timer?: NodeJS.Timeout;
  private kickoff?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === "test") return;
    // Keep running bills current even when nobody opens the chart.
    this.kickoff = setTimeout(() => void this.syncAllActive(), 30_000);
    this.kickoff.unref();
    this.timer = setInterval(() => void this.syncAllActive(), HOUR_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.kickoff) clearTimeout(this.kickoff);
  }

  async syncAllActive() {
    try {
      const active = await this.prisma.admission.findMany({
        where: { status: "ADMITTED" },
        select: { id: true },
      });
      for (const { id } of active) {
        try {
          await this.syncBedDays(id);
        } catch (err) {
          this.logger.warn(
            `Bed-day sync failed for admission ${id}: ${(err as Error).message}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(`Bed-day sync sweep failed: ${(err as Error).message}`);
    }
  }

  /**
   * Post every bed day not yet on the bill, up to the discharge order (or now).
   * Returns the number of days posted.
   */
  async syncBedDays(admissionId: string, actorId?: string): Promise<number> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.postMissing(admissionId, actorId);
      } catch (err) {
        // Another request posted the same day (or created the invoice) first:
        // re-read and post whatever is still missing.
        const raced =
          (err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === "P2002") ||
          err instanceof ConflictException;
        if (!raced || attempt === 1) throw err;
      }
    }
    return 0;
  }

  private async postMissing(admissionId: string, actorId?: string) {
    const admission = await this.prisma.admission.findUnique({
      where: { id: admissionId },
      include: {
        ward: { select: { name: true, dailyRateCents: true } },
        bed: { select: { code: true } },
      },
    });
    if (
      !admission ||
      !["ADMITTED", "DISCHARGE_PENDING"].includes(admission.status) ||
      !admission.admittedAt ||
      !admission.ward ||
      admission.ward.dailyRateCents < 1
    )
      return 0;

    const upTo = admission.dischargeOrderedAt ?? new Date();
    const total = countBedDays(admission.admittedAt, upTo);
    const posted = await this.prisma.invoiceItem.findMany({
      where: {
        invoice: { encounterId: admission.encounterId },
        sourceId: { startsWith: bedDayPrefix(admission.id) },
      },
      select: { sourceId: true },
    });
    const days = missingBedDays(
      total,
      posted
        .map((row) => bedDayFromSourceId(admission.id, row.sourceId))
        .filter((day): day is number => day != null),
    );
    if (days.length === 0) return 0;

    const where = admission.bed
      ? `${admission.ward.name} / Bed ${admission.bed.code}`
      : admission.ward.name;
    const lines: ChargeLine[] = days.map((day) => ({
      type: "BED",
      description: `Bed day ${day} - ${where}`,
      sourceId: bedDaySourceId(admission.id, day),
      quantity: 1,
      unitPriceCents: admission.ward!.dailyRateCents,
    }));
    await this.billing.addLinesAndEnsurePayable(
      admission.encounterId,
      lines,
      actorId ?? admission.admittedById ?? admission.attendingDoctorId,
    );
    return days.length;
  }
}
