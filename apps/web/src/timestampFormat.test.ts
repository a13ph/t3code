import { describe, expect, it } from "vite-plus/test";

import {
  formatDayAwareTimestamp,
  formatUpcomingTimestamp,
  parseTimeOfDay24,
  timeOfDayInputKind,
} from "./timestampFormat";

describe("time-of-day entry", () => {
  it("takes typed 24-hour times without an AM/PM switch", () => {
    expect(parseTimeOfDay24("09")).toBe("09:00");
    expect(parseTimeOfDay24("9")).toBe("09:00");
    expect(parseTimeOfDay24("21")).toBe("21:00");
    expect(parseTimeOfDay24("0930")).toBe("09:30");
    expect(parseTimeOfDay24("9:05")).toBe("09:05");
    expect(parseTimeOfDay24(" 23.59 ")).toBe("23:59");
    expect(parseTimeOfDay24("00:00")).toBe("00:00");
    expect(parseTimeOfDay24("24")).toBeNull();
    expect(parseTimeOfDay24("12:60")).toBeNull();
    expect(parseTimeOfDay24("9am")).toBeNull();
    expect(parseTimeOfDay24("")).toBeNull();
  });

  it("follows the time format setting instead of the OS clock", () => {
    expect(timeOfDayInputKind("24-hour")).toBe("24-hour-text");
    expect(timeOfDayInputKind("12-hour")).toBe("native");
  });
});

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});
