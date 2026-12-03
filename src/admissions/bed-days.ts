const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Bed days to charge: one per *started* 24h from admission, minimum 1.
 * 0h-24h -> 1, 24h + 1ms -> 2, ...
 */
export function countBedDays(admittedAt: Date, upTo: Date): number {
  const elapsed = upTo.getTime() - admittedAt.getTime();
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 1;
  return Math.max(1, Math.ceil(elapsed / DAY_MS));
}

/** Length of stay in whole days for display/reporting (same rule as billing). */
export const lengthOfStayDays = countBedDays;

/** invoice_items.source_id for bed day `day` of an admission. */
export function bedDaySourceId(admissionId: string, day: number): string {
  return `BED:${admissionId}:${day}`;
}

export function bedDayPrefix(admissionId: string): string {
  return `BED:${admissionId}:`;
}

/** Parse the day number out of a bed-day source id (null if not one). */
export function bedDayFromSourceId(
  admissionId: string,
  sourceId: string | null | undefined,
): number | null {
  const prefix = bedDayPrefix(admissionId);
  if (!sourceId?.startsWith(prefix)) return null;
  const day = Number(sourceId.slice(prefix.length));
  return Number.isInteger(day) && day > 0 ? day : null;
}

/** Days 1..total that have not been posted yet. */
export function missingBedDays(
  total: number,
  posted: Iterable<number>,
): number[] {
  const have = new Set(posted);
  const missing: number[] = [];
  for (let day = 1; day <= total; day += 1)
    if (!have.has(day)) missing.push(day);
  return missing;
}
