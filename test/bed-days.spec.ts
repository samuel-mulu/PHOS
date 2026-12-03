import {
  bedDayFromSourceId,
  bedDaySourceId,
  countBedDays,
  missingBedDays,
} from "../src/admissions/bed-days";

const H = 60 * 60 * 1000;
const at = new Date("2026-12-01T10:00:00Z");
const plus = (ms: number) => new Date(at.getTime() + ms);

describe("bed day charging", () => {
  it("charges one day per started 24h, minimum one", () => {
    expect(countBedDays(at, at)).toBe(1);
    expect(countBedDays(at, plus(23 * H))).toBe(1);
    expect(countBedDays(at, plus(24 * H))).toBe(1);
    expect(countBedDays(at, plus(24 * H + 60_000))).toBe(2);
    expect(countBedDays(at, plus(72 * H + 1))).toBe(4);
  });
  it("never goes below one for clock skew", () => {
    expect(countBedDays(at, plus(-5 * H))).toBe(1);
  });
  it("round-trips bed day source ids", () => {
    const id = "5b1c7f0e-0000-4000-8000-000000000001";
    expect(bedDayFromSourceId(id, bedDaySourceId(id, 3))).toBe(3);
    expect(bedDayFromSourceId(id, "BED:other:3")).toBeNull();
    expect(bedDayFromSourceId(id, null)).toBeNull();
  });
  it("lists only the days not yet posted", () => {
    expect(missingBedDays(4, [1, 3])).toEqual([2, 4]);
    expect(missingBedDays(2, [1, 2])).toEqual([]);
  });
});
