import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { DESK_NOTIFY_ROLES } from "../common/constants/desk-roles";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  calculateInvoiceTotals,
  invoiceDueNow,
  invoiceStatusFor,
} from "../common/domain/finance";
import { InvoiceItemType } from "../generated/prisma/client";
import { CreateInvoiceDto } from "./dto/billing.dto";

/** One charge line added to a visit's running invoice. */
export interface ChargeLine {
  type: InvoiceItemType;
  description: string;
  sourceId?: string;
  quantity: number;
  unitPriceCents: number;
}

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}
  /**
   * @param opts.internal server-side callers (inpatient bed days) may add
   *   line types other than PROCEDURE / OTHER.
   */
  async create(
    encounterId: string,
    dto: CreateInvoiceDto,
    actorId: string,
    opts: { internal?: boolean } = {},
  ) {
    const encounter = await this.prisma.encounter.findFirst({
      where: { id: encounterId, deletedAt: null },
    });
    if (!encounter) throw new NotFoundException("Encounter not found");
    const existing = await this.prisma.invoice.findUnique({
      where: { encounterId },
    });
    if (existing)
      throw new ConflictException("Encounter already has an invoice");
    if (
      !opts.internal &&
      dto.additionalItems.some(
        (item) => !["PROCEDURE", "OTHER"].includes(item.type),
      )
    )
      throw new BadRequestException(
        "Only procedure or other manual items may be added",
      );
    const [service, labItems, dispensedItems] = await Promise.all([
      encounter.serviceId
        ? this.prisma.service.findUnique({ where: { id: encounter.serviceId } })
        : Promise.resolve(null),
      this.prisma.labOrderItem.findMany({
        where: { labOrder: { encounterId, status: "VERIFIED" } },
        include: { labTest: true },
      }),
      this.prisma.prescriptionItem.findMany({
        where: {
          prescription: { encounterId },
          dispensedQuantity: { gt: 0 },
        },
        include: { medicine: true },
      }),
    ]);
    const items = [
      ...(service
        ? [
            {
              type: "CONSULTATION" as const,
              description: service.name,
              sourceId: service.id,
              quantity: 1,
              unitPriceCents: service.priceCents,
            },
          ]
        : []),
      ...labItems
        .filter((item) => item.priceCents > 0)
        .map((item) => ({
          type: "LAB" as const,
          description: item.labTest.name,
          sourceId: item.id,
          quantity: 1,
          unitPriceCents: item.priceCents,
        })),
      ...dispensedItems.map((item) => ({
        type: "MEDICINE" as const,
        description: item.medicine.name,
        sourceId: item.id,
        quantity: item.dispensedQuantity,
        unitPriceCents: item.medicine.sellingPriceCents,
      })),
      ...dto.additionalItems,
    ];
    if (items.length === 0)
      throw new BadRequestException(
        "Nothing to bill - pick a clinic service or add line items",
      );
    let totals: { subtotalCents: number; totalCents: number };
    try {
      totals = calculateInvoiceTotals(items, dto.discountCents);
    } catch {
      throw new BadRequestException("Discount cannot exceed subtotal");
    }
    return this.prisma.$transaction(async (tx) => {
      const seq = await tx.$queryRaw<
        Array<{ nextval: bigint }>
      >`SELECT nextval('invoice_number_seq')`;
      const invoice = await tx.invoice.create({
        data: {
          invoiceNumber: `INV-${new Date().getUTCFullYear()}-${seq[0].nextval.toString().padStart(6, "0")}`,
          encounterId,
          patientId: encounter.patientId,
          subtotalCents: totals.subtotalCents,
          discountCents: dto.discountCents,
          totalCents: totals.totalCents,
          issuedById: actorId,
          items: {
            create: items.map((item) => ({
              ...item,
              totalCents: item.quantity * item.unitPriceCents,
            })),
          },
        },
        include: { items: true },
      });
      await this.audit.create(
        {
          actorId,
          action: "invoice.created",
          entityType: "Invoice",
          entityId: invoice.id,
        },
        tx,
      );
      return invoice;
    });
  }
  async find(id: string) {
    const item = await this.prisma.invoice.findUnique({
      where: { id },
      include: {
        patient: true,
        encounter: true,
        items: true,
        payments: { include: { refunds: true } },
        freeRequestedBy: {
          select: { id: true, firstName: true, lastName: true },
        },
        adjustments: {
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            type: true,
            amountCents: true,
            reason: true,
            createdAt: true,
            recordedBy: { select: { id: true, firstName: true, lastName: true } },
            requestedBy: { select: { id: true, firstName: true, lastName: true } },
          },
        },
      },
    });
    if (!item) throw new NotFoundException("Invoice not found");
    return item;
  }
  async issue(id: string, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUnique({
        where: { id },
        include: { encounter: true },
      });
      if (!invoice || invoice.status !== "DRAFT")
        throw new ConflictException("Only a draft invoice can be issued");
      await tx.invoice.update({
        where: { id },
        data: { status: "ISSUED", issuedAt: new Date() },
      });
      const encounter = invoice.encounter;
      // Early consultation-fee invoices keep triage/doctor status.
      // Only put the patient on the cashier queue when care is finished
      // or they were explicitly sent to pay (mid-visit charge).
      const consultation = await tx.consultation.findUnique({
        where: { encounterId: encounter.id },
        select: { status: true },
      });
      const holdAtCashier =
        consultation?.status === "FINALIZED" ||
        consultation?.status === "CORRECTED" ||
        encounter.status === "WAITING_PAYMENT" ||
        Boolean(encounter.paymentReturnStation);

      if (holdAtCashier) {
        const openCashier = await tx.queueEntry.findFirst({
          where: {
            encounterId: encounter.id,
            station: "CASHIER",
            status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
          },
        });
        if (!openCashier) {
          await tx.queueEntry.create({
            data: {
              encounterId: encounter.id,
              station: "CASHIER",
              priority: encounter.priority,
            },
          });
        }
        if (encounter.status !== "WAITING_PAYMENT") {
          await tx.encounter.update({
            where: { id: encounter.id },
            data: { status: "WAITING_PAYMENT" },
          });
        }
      }
      await this.notifications.createForRoles(
        DESK_NOTIFY_ROLES,
        {
          type: "SYSTEM",
          title: "Invoice ready for payment",
          message: `${invoice.invoiceNumber} - collect payment at cashier`,
          entityType: "Invoice",
          entityId: id,
        },
        tx,
      );
      await this.audit.create(
        {
          actorId,
          action: "invoice.issued",
          entityType: "Invoice",
          entityId: id,
        },
        tx,
      );
      return tx.invoice.findUniqueOrThrow({
        where: { id },
        include: {
          patient: true,
          encounter: true,
          items: true,
          payments: { include: { refunds: true } },
        },
      });
    });
  }
  async voidInvoice(id: string, actorId: string) {
    const result = await this.prisma.invoice.updateMany({
      where: { id, status: { in: ["DRAFT", "ISSUED"] }, paidCents: 0 },
      data: { status: "VOID" },
    });
    if (!result.count)
      throw new ConflictException("Paid or closed invoice cannot be voided");
    await this.audit.create({
      actorId,
      action: "invoice.voided",
      entityType: "Invoice",
      entityId: id,
    });
    return this.find(id);
  }

  /**
   * Ensure an payable invoice exists with this ad-hoc charge line.
   * Creates invoice, or appends a line and recalculates totals.
   * Issues draft invoices so cashier can collect.
   */
  async addChargeAndEnsurePayable(
    encounterId: string,
    description: string,
    amountCents: number,
    actorId: string,
    sourceId?: string,
    opts: { type?: InvoiceItemType; quantity?: number } = {},
  ) {
    return this.addLinesAndEnsurePayable(
      encounterId,
      [
        {
          type: opts.type ?? "OTHER",
          description,
          sourceId,
          quantity: opts.quantity ?? 1,
          unitPriceCents: amountCents,
        },
      ],
      actorId,
    );
  }

  /**
   * Append one or more charge lines to the visit's invoice (creating and
   * issuing it when missing) and recalculate totals. The invoice row is
   * locked so concurrent charges (e.g. bed-day posting) never lose a line.
   */
  async addLinesAndEnsurePayable(
    encounterId: string,
    lines: ChargeLine[],
    actorId: string,
  ) {
    if (lines.length === 0)
      throw new BadRequestException("Nothing to charge");
    const clean = lines.map((line) => {
      const description = line.description.trim();
      if (!description)
        throw new BadRequestException("Service description is required");
      if (!Number.isInteger(line.unitPriceCents) || line.unitPriceCents < 1)
        throw new BadRequestException("Amount must be at least 1 cent");
      if (!Number.isInteger(line.quantity) || line.quantity < 1)
        throw new BadRequestException("Quantity must be at least 1");
      return { ...line, description };
    });

    const encounter = await this.prisma.encounter.findFirst({
      where: { id: encounterId, deletedAt: null },
    });
    if (!encounter) throw new NotFoundException("Encounter not found");

    const existing = await this.prisma.invoice.findUnique({
      where: { encounterId },
    });

    if (existing?.status === "VOID")
      throw new ConflictException("Invoice is void - cannot add charges");
    // PAID is allowed: mid-visit lab/ultrasound adds a new unpaid balance.

    if (!existing) {
      const created = await this.create(
        encounterId,
        { additionalItems: clean, discountCents: 0 },
        actorId,
        { internal: true },
      );
      return this.issue(created.id, actorId);
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${existing.id}::uuid FOR UPDATE`;
      const locked = await tx.invoice.findUniqueOrThrow({
        where: { id: existing.id },
      });

      await tx.invoiceItem.createMany({
        data: clean.map((line) => ({
          invoiceId: existing.id,
          type: line.type,
          description: line.description,
          sourceId: line.sourceId,
          quantity: line.quantity,
          unitPriceCents: line.unitPriceCents,
          totalCents: line.quantity * line.unitPriceCents,
        })),
      });

      const items = await tx.invoiceItem.findMany({
        where: { invoiceId: existing.id },
      });
      let totals: { subtotalCents: number; totalCents: number };
      try {
        totals = calculateInvoiceTotals(items, locked.discountCents);
      } catch {
        throw new BadRequestException("Discount cannot exceed subtotal");
      }

      if (totals.totalCents < locked.paidCents)
        throw new ConflictException(
          "New total would be less than amount already paid",
        );

      const nextStatus = invoiceStatusFor({
        totalCents: totals.totalCents,
        paidCents: locked.paidCents,
        waivedCents: locked.waivedCents,
      });

      const invoice = await tx.invoice.update({
        where: { id: existing.id },
        data: {
          subtotalCents: totals.subtotalCents,
          totalCents: totals.totalCents,
          status: nextStatus,
          issuedAt: locked.issuedAt ?? new Date(),
        },
        include: {
          patient: true,
          encounter: true,
          items: true,
          payments: { include: { refunds: true } },
        },
      });

      await this.audit.create(
        {
          actorId,
          action: "invoice.charge_added",
          entityType: "Invoice",
          entityId: existing.id,
          newValues: {
            lines: clean.map((l) => ({
              type: l.type,
              description: l.description,
              quantity: l.quantity,
              unitPriceCents: l.unitPriceCents,
            })),
          },
        },
        tx,
      );

      return invoice;
    });
  }

  /**
   * Doctor asks the cashier to make part or all of a charge free. Stays pending
   * on the invoice until the cashier confirms (waive) or the patient leaves.
   */
  async addFreeRequest(
    invoiceId: string,
    freeCents: number,
    reason: string,
    actorId: string,
  ) {
    const trimmed = reason.trim();
    if (!Number.isInteger(freeCents) || freeCents < 1)
      throw new BadRequestException("Free amount must be at least 1 cent");
    if (trimmed.length < 3)
      throw new BadRequestException("Give a reason for making it free");
    return this.prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
      });
      const requested = Math.min(
        invoice.freeRequestCents + freeCents,
        invoiceDueNow(invoice),
      );
      const reasonText = invoice.freeRequestReason
        ? `${invoice.freeRequestReason}; ${trimmed}`
        : trimmed;
      await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          freeRequestCents: requested,
          freeRequestReason: reasonText.slice(0, 500),
          freeRequestedById: actorId,
        },
      });
      await this.audit.create(
        {
          actorId,
          action: "invoice.free_requested",
          entityType: "Invoice",
          entityId: invoiceId,
          newValues: { freeCents, reason: trimmed },
        },
        tx,
      );
    });
  }
}
