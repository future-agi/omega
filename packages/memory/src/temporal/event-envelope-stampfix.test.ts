import { describe, expect, it } from "vitest";

import { proposeEventTimeEnvelope } from "./event-envelope.js";
import { parseStampInstant } from "./relative-time.js";

// Offset-less stamps the resolver reads but a whole-stamp parse once missed: they must date (read in UTC), not abstain.
const FORMS: ReadonlyArray<readonly [string, string]> = [
  ["2023-05-08T23:30:00.123456", "2023-05-08T23:30:00.123Z"],
  ["2023-05-08T23:30:00.123", "2023-05-08T23:30:00.123Z"],
  ["2023-05-08 23:30:00.5", "2023-05-08T23:30:00.500Z"],
  ["2023-05-08 23:30:00 GMT", "2023-05-08T23:30:00.000Z"],
  ["2023-05-08 23:30 utc", "2023-05-08T23:30:00.000Z"],
  ["2023-05-08 23:30 UTC", "2023-05-08T23:30:00.000Z"],
  ["2023-05-08 11:30 PM", "2023-05-08T23:30:00.000Z"],
  ["2023-05-08 12:05 am", "2023-05-08T00:05:00.000Z"]
];

describe("offset-less stamp forms that the resolver reads still date", () => {
  for (const [stamp, instant] of FORMS) {
    it(`"${stamp}" anchors on the written day, recorded at the UTC instant`, () => {
      const envelope = proposeEventTimeEnvelope("I moved yesterday.", stamp);
      expect(envelope?.validFrom, stamp).toBe("2023-05-07T00:00:00.000Z");
      expect(envelope?.recordedAt, stamp).toBe(instant);
      expect(parseStampInstant(stamp), stamp).toBe(instant);
    });
  }

  it("a provably impossible date or clock still abstains", () => {
    for (const stamp of ["2023-02-30 10:00:00.5", "2023-05-08T24:00:00.5", "2023-05-08 13:30 PM", "2023-05-08 00:30 AM",
      "2023-02-30 11:30 PM", "2023-02-30 10:00 UTC", "2023-05-08 10:61 GMT", "2023/02/29 10:00"]) {
      expect(proposeEventTimeEnvelope("I moved yesterday.", stamp), stamp).toBeUndefined();
    }
  });

  it("an offset or Z stamp is byte-identical to before (golden)", () => {
    const at = (stamp: string) => proposeEventTimeEnvelope("I moved yesterday.", stamp)?.recordedAt;
    expect(at("2023-05-08T23:30:00Z")).toBe("2023-05-08T23:30:00.000Z");
    expect(at("2023-05-08T23:30:00.123Z")).toBe("2023-05-08T23:30:00.123Z");
    expect(at("2023-05-08T23:30:00+05:30")).toBe("2023-05-08T18:00:00.000Z");
    expect(at("2023-05-08T23:30:00.123+05:30")).toBe("2023-05-08T18:00:00.123Z");
    expect(at("2023-05-08T23:30:00-05:00")).toBe("2023-05-09T04:30:00.000Z");
    expect(parseStampInstant("2023-05-08T23:30:00Z")).toBeUndefined();
    expect(parseStampInstant("2023-05-08T23:30:00+05:30")).toBeUndefined();
  });
});
