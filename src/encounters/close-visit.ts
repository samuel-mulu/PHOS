import { Prisma } from "../generated/prisma/client";

/**
 * Close a visit inside an existing transaction: sign a still-draft
 * consultation, mark the encounter COMPLETED and finish open queue entries.
 * Shared by the paid-visit auto-close and inpatient discharge.
 */
export async function closeVisitTx(
  tx: Prisma.TransactionClient,
  encounterId: string,
  now: Date = new Date(),
) {
  const consultation = await tx.consultation.findFirst({
    where: { encounterId, deletedAt: null },
  });
  if (consultation?.status === "DRAFT") {
    await tx.consultation.update({
      where: { id: consultation.id },
      data: { status: "FINALIZED", finalizedAt: now },
    });
  }
  await tx.encounter.update({
    where: { id: encounterId },
    data: {
      status: "COMPLETED",
      closedAt: now,
      paymentReturnStation: null,
    },
  });
  await tx.queueEntry.updateMany({
    where: {
      encounterId,
      status: { in: ["WAITING", "CALLED", "IN_SERVICE"] },
    },
    data: { status: "COMPLETED", completedAt: now },
  });
}
