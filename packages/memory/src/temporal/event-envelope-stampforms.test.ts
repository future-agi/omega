import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryMemoryStore } from "../stores/memory.js";
import { readBitemporalEnvelope } from "./envelope.js";
import { ingestMemoryDocument } from "../ingest/pipeline.js";
import { proposeEventTimeEnvelope } from "./event-envelope.js";

// Stamp forms the relative-date resolver accepts. An offset-less form is read in UTC, never in the host's zone.
const FORMS: ReadonlyArray<readonly [string, string, string]> = [
  ["LoCoMo", "1:56 pm on 8 May, 2023", "2023-05-08T13:56:00.000Z"],
  ["LoCoMo morning", "9:05 am on 8 May, 2023", "2023-05-08T09:05:00.000Z"],
  ["LoCoMo 12 am", "12:30 am on 8 May, 2023", "2023-05-08T00:30:00.000Z"],
  ["LoCoMo 12 pm", "12:30 pm on 8 May, 2023", "2023-05-08T12:30:00.000Z"],
  ["space ISO", "2023-05-08 13:56:00", "2023-05-08T13:56:00.000Z"],
  ["space ISO no seconds", "2023-05-08 13:56", "2023-05-08T13:56:00.000Z"],
  ["T ISO without offset", "2023-05-08T13:56:00", "2023-05-08T13:56:00.000Z"],
  ["slashed with time", "2023/05/08 (Mon) 13:56", "2023-05-08T13:56:00.000Z"],
  ["slashed date only", "2023/05/08", "2023-05-08T00:00:00.000Z"]
];

describe("event-time envelopes accept the resolver's stamp forms", () => {
  for (const [name, stamp, instant] of FORMS) {
    it(`${name}: "yesterday" anchors on the written day and the envelope records the UTC instant`, () => {
      const envelope = proposeEventTimeEnvelope("I moved yesterday.", stamp);
      expect(envelope?.validFrom).toBe("2023-05-07T00:00:00.000Z");
      expect(envelope?.recordedAt).toBe(instant);
    });
    it(`${name}: coarse "last month" anchors on the previous month`, () => {
      const envelope = proposeEventTimeEnvelope("I moved last month.", stamp, { coarse: true });
      expect(envelope?.validFrom).toBe("2023-04-01T00:00:00.000Z");
      expect(envelope?.validFromPrecision).toBe("month");
    });
  }

  it("an explicit offset or Z keeps its instant byte-identical", () => {
    const at = (stamp: string) => proposeEventTimeEnvelope("I moved yesterday.", stamp);
    expect(at("2023-05-08T13:56:00Z")?.recordedAt).toBe("2023-05-08T13:56:00.000Z");
    expect(at("2023-05-08T13:56:00+02:00")?.recordedAt).toBe("2023-05-08T11:56:00.000Z");
    expect(at("2023-05-08T13:56:00-05:00")?.recordedAt).toBe("2023-05-08T18:56:00.000Z");
    expect(at("2023-05-08T13:56:00.250Z")?.recordedAt).toBe("2023-05-08T13:56:00.250Z");
  });

  it("an unparseable or impossible stamp still abstains", () => {
    for (const stamp of ["", "sometime in May", "1:56 on 8 May, 2023", "13:56 pm on 8 May, 2023", "2023-02-30 10:00:00",
      "2023-05-08 24:00:00", "2023-05-08 10:61", "2023/02/30 10:00", "1:56 pm on 31 Feb, 2023"]) {
      expect(proposeEventTimeEnvelope("I moved yesterday.", stamp), stamp).toBeUndefined();
    }
  });
});

describe("ingest of a LoCoMo-stamped turn", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-03-03T12:34:56.000Z"); });
  afterEach(() => { vi.useRealTimers(); });
  const run = async (extra: { autoEventTime?: boolean }) => {
    const store = new InMemoryMemoryStore();
    await ingestMemoryDocument({
      id: "locomo-turn", text: "Yesterday I moved to Cedar Hall.", format: "prose", recordedAt: "1:56 pm on 8 May, 2023",
      binding: { scope: "workspace", workspaceId: "locomo-workspace" },
      provenance: { sourceUri: "synthetic://locomo", channel: "paste", actor: "synthetic-author" }
    } as never, { store, ...extra });
    const [stored] = await store.list("workspace");
    return stored!;
  };
  it("gets an envelope when event time is on", async () => {
    const envelope = readBitemporalEnvelope((await run({ autoEventTime: true })).metadata);
    expect(envelope?.validFrom).toBe("2023-05-07T00:00:00.000Z");
    expect(envelope?.recordedAt).toBe("2023-05-08T13:56:00.000Z");
  });
  it("gets none when event time is off", async () => {
    expect((await run({ autoEventTime: false })).metadata).not.toHaveProperty("omegaTemporal");
  });
});
