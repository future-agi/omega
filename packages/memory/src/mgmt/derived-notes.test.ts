// D2 (dreaming): a pure, model-free fold of existing conversation-fact records into dated, cited notes.
// Evidence class: deterministic fixtures (hand-built records carrying the metadata the fact extractor writes).
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import { buildDerivedNotes, DERIVED_NOTES_HEADER, DERIVED_NOTES_MAX_LINES } from "./derived-notes.js";

function fact(id: string, relation: string, object: string, over: { event?: boolean; timestamp?: string; eventDay?: string; subject?: string;
  negated?: boolean; status?: string; noFact?: boolean; session?: string; turn?: number; subjectId?: string } = {}): MemoryRecord {
  const subject = over.subject ?? "Alice";
  return {
    id, scope: "user", ownerId: "u", content: `${subject} ${relation} ${object}`, tags: [], importance: 1,
    createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z",
    ...(over.noFact === true ? {} : {
      metadata: {
        source: { conversationId: "c", sessionId: over.session ?? `s-${id}`, ...(over.turn === undefined ? {} : { turnIndex: over.turn }),
          ...(over.timestamp === undefined ? {} : { timestamp: over.timestamp }) },
        fact: {
          version: "conversation-fact/v1", subject, ...(over.subjectId === undefined ? {} : { subjectId: over.subjectId }), relation, object, event: over.event ?? false, negated: over.negated ?? false,
          assertionStatus: over.status ?? "asserted",
          ...(over.eventDay === undefined ? {} : { eventTime: { value: over.eventDay, granularity: "day" } })
        }
      }
    })
  } as MemoryRecord;
}

describe("buildDerivedNotes (D2 fold)", () => {
  it("four sessions of 'I read <book>' event facts give one list note: 4 items, each dated and cited", () => {
    const records = [
      fact("r1", "read", "Dune", { event: true, timestamp: "2026-01-05T10:00:00.000Z" }),
      fact("r2", "read", "Emma", { event: true, timestamp: "2026-02-05T10:00:00.000Z" }),
      fact("r3", "read", "Ulysses", { event: true, timestamp: "2026-03-05T10:00:00.000Z" }),
      fact("r4", "read", "Beloved", { event: true, timestamp: "2026-04-05T10:00:00.000Z" })
    ];
    const notes = buildDerivedNotes(records)!;
    expect(notes.lines).toHaveLength(1);
    const line = notes.lines[0]!;
    expect(line).toContain("Alice read: 4 items");
    for (const [object, day, id] of [["Dune", "2026-01-05", "r1"], ["Emma", "2026-02-05", "r2"], ["Ulysses", "2026-03-05", "r3"], ["Beloved", "2026-04-05", "r4"]]) {
      expect(line).toContain(`${object} (${day}, [mem:${id}])`);
    }
    expect(notes.text.startsWith(DERIVED_NOTES_HEADER)).toBe(true);
    expect(notes.omitted).toBe(0);
  });

  it("a job change over three sessions gives a timeline in date order, whatever the record order", () => {
    const records = [
      fact("j3", "state:job", "director", { timestamp: "2026-09-01T00:00:00.000Z" }),
      fact("j1", "state:job", "engineer", { timestamp: "2026-01-01T00:00:00.000Z" }),
      fact("j2", "state:job", "manager", { timestamp: "2026-05-01T00:00:00.000Z" })
    ];
    const [line] = buildDerivedNotes(records)!.lines;
    expect(line).toBe("Alice job: engineer (from 2026-01-01, [mem:j1]) -> manager (from 2026-05-01, [mem:j2]) -> director (from 2026-09-01, [mem:j3])");
  });

  it("an event time on the fact wins over the source timestamp", () => {
    const records = [
      fact("e1", "visited", "Rome", { event: true, timestamp: "2026-06-01T00:00:00.000Z", eventDay: "2025-03-02" }),
      fact("e2", "visited", "Oslo", { event: true, timestamp: "2026-06-02T00:00:00.000Z" })
    ];
    const [line] = buildDerivedNotes(records)!.lines;
    expect(line).toContain("Rome (2025-03-02, [mem:e1])");
    expect(line.indexOf("Rome")).toBeLessThan(line.indexOf("Oslo"));
  });

  it("facts without a date are listed undated, last", () => {
    const records = [
      fact("u1", "read", "Zorba", { event: true }),
      fact("d1", "read", "Dune", { event: true, timestamp: "2026-01-05T00:00:00.000Z" }),
      fact("d2", "read", "Emma", { event: true, timestamp: "2026-02-05T00:00:00.000Z" })
    ];
    const [line] = buildDerivedNotes(records)!.lines;
    expect(line).toContain("3 items");
    expect(line.indexOf("Emma")).toBeLessThan(line.indexOf("Zorba"));
    expect(line).toContain("Zorba (undated, [mem:u1])");
  });

  it("records without fact metadata, negated or non-asserted facts, and single values give no note", () => {
    expect(buildDerivedNotes([fact("n1", "read", "Dune", { noFact: true }), fact("n2", "read", "Emma", { noFact: true })])).toBeUndefined();
    expect(buildDerivedNotes([
      fact("a", "read", "Dune", { event: true, negated: true, timestamp: "2026-01-05T00:00:00.000Z" }),
      fact("b", "read", "Emma", { event: true, status: "hypothetical", timestamp: "2026-02-05T00:00:00.000Z" })
    ])).toBeUndefined();
    expect(buildDerivedNotes([fact("only", "state:job", "engineer", { timestamp: "2026-01-01T00:00:00.000Z" })])).toBeUndefined();
    expect(buildDerivedNotes([])).toBeUndefined();
  });

  it("is capped (at most the line limit, about 600 tokens) and reports what it left out", () => {
    const records: MemoryRecord[] = [];
    for (let s = 0; s < DERIVED_NOTES_MAX_LINES + 5; s++) {
      records.push(fact(`a${s}`, "state:city", "Paris", { subject: `Person${s}`, timestamp: "2026-01-01T00:00:00.000Z" }),
        fact(`b${s}`, "state:city", "Rome", { subject: `Person${s}`, timestamp: "2026-02-01T00:00:00.000Z" }));
    }
    const notes = buildDerivedNotes(records)!;
    expect(notes.lines.length).toBeLessThanOrEqual(DERIVED_NOTES_MAX_LINES);
    expect(notes.lines.join("\n").length).toBeLessThanOrEqual(2400);
    expect(notes.omitted).toBe(DERIVED_NOTES_MAX_LINES + 5 - notes.lines.length);
    expect(notes.omitted).toBeGreaterThan(0);
    expect(notes.text).toContain(`${notes.omitted} more notes omitted`);
  });

  it("reads own data only: an accessor on the fact is never invoked", () => {
    const record = fact("g1", "read", "Dune", { event: true, timestamp: "2026-01-05T00:00:00.000Z" });
    const trap = (record.metadata as { fact: object }).fact;
    Object.defineProperty(trap, "object", { enumerable: true, get() { throw new Error("getter ran"); } });
    expect(() => buildDerivedNotes([record, fact("g2", "read", "Emma", { event: true, timestamp: "2026-02-05T00:00:00.000Z" })])).not.toThrow();
  });
});

// d2fix (lens #6383): a note that is wrong is worse than no note. Uncertain order or identity renders no arrow.
describe("buildDerivedNotes (d2fix: timeline correctness)", () => {
  const day = "2026-06-01";
  const lines = (records: MemoryRecord[]) => buildDerivedNotes(records)?.lines ?? [];

  it("a same-day correction reads Paris -> Lyon in both pack orders (full instant, then turn index)", () => {
    const paris = fact("p", "state:city", "Paris", { timestamp: `${day}T08:00:00.000Z`, session: "s", turn: 1 });
    const lyon = fact("l", "state:city", "Lyon", { timestamp: `${day}T09:00:00.000Z`, session: "s", turn: 2, status: "corrected" });
    const expected = [`Alice city: Paris (from ${day}, [mem:p]) -> Lyon (from ${day}, [mem:l])`];
    expect(lines([paris, lyon])).toEqual(expected);
    expect(lines([lyon, paris])).toEqual(expected);
    // The same instant is ordered by the source turn index.
    const a = fact("a", "state:city", "Paris", { timestamp: `${day}T08:00:00.000Z`, session: "s", turn: 3 });
    const b = fact("b", "state:city", "Lyon", { timestamp: `${day}T08:00:00.000Z`, session: "s", turn: 4, status: "corrected" });
    expect(lines([b, a])).toEqual([`Alice city: Paris (from ${day}, [mem:a]) -> Lyon (from ${day}, [mem:b])`]);
  });

  it("two versions that cannot be ordered get no arrow between them", () => {
    const [line] = lines([fact("a", "state:city", "Paris", { timestamp: `${day}T08:00:00.000Z`, session: "s1" }),
      fact("b", "state:city", "Lyon", { timestamp: `${day}T08:00:00.000Z`, session: "s2" })]);
    expect(line).toContain("Paris");
    expect(line).toContain("Lyon");
    expect(line).not.toContain("->");
  });

  it("an undated version is never in the arrow chain; it is appended as also mentioned", () => {
    const records = [fact("u", "state:city", "Paris"), fact("a", "state:city", "Lyon", { timestamp: "2026-03-01T00:00:00.000Z" }),
      fact("b", "state:city", "Rome", { timestamp: "2026-05-01T00:00:00.000Z" })];
    expect(lines(records)).toEqual(["Alice city: Lyon (from 2026-03-01, [mem:a]) -> Rome (from 2026-05-01, [mem:b]); also mentioned (undated): Paris [mem:u]"]);
    expect(lines([fact("u", "state:city", "Paris"), fact("a", "state:city", "Lyon", { timestamp: "2026-03-01T00:00:00.000Z" })])).toEqual([]);
  });

  it("a restated state is not a change: equal consecutive values collapse (case and spacing blind), keeping the earliest day", () => {
    expect(lines([fact("a", "state:city", "Paris", { timestamp: "2026-01-01T00:00:00.000Z" }), fact("b", "state:city", "Paris", { timestamp: "2026-02-01T00:00:00.000Z" })])).toEqual([]);
    expect(lines([fact("a", "state:city", "Paris", { timestamp: "2026-01-01T00:00:00.000Z" }), fact("b", "state:city", "paris", { timestamp: "2026-02-01T00:00:00.000Z" }),
      fact("c", "state:city", "Lyon", { timestamp: "2026-03-01T00:00:00.000Z" })]))
      .toEqual(["Alice city: Paris (from 2026-01-01, [mem:a]) -> Lyon (from 2026-03-01, [mem:c])"]);
    expect(lines([fact("a", "state:city", "New  York", { timestamp: "2026-01-01T00:00:00.000Z" }), fact("b", "state:city", "new york", { timestamp: "2026-02-01T00:00:00.000Z" })])).toEqual([]);
  });

  it("two people with the same name but different subject ids are never merged into one timeline", () => {
    expect(lines([fact("a", "state:city", "Paris", { subject: "Sam", subjectId: '["c","participant","u1"]', timestamp: "2026-01-01T00:00:00.000Z" }),
      fact("b", "state:city", "Lyon", { subject: "Sam", subjectId: '["c","participant","u2"]', timestamp: "2026-02-01T00:00:00.000Z" })])).toEqual([]);
    expect(lines([fact("a", "state:city", "Paris", { subject: "Sam", subjectId: '["c","participant","u1"]', timestamp: "2026-01-01T00:00:00.000Z" }),
      fact("b", "state:city", "Lyon", { subject: "Sam", subjectId: '["c","participant","u1"]', timestamp: "2026-02-01T00:00:00.000Z" })]))
      .toEqual(["Sam city: Paris (from 2026-01-01, [mem:a]) -> Lyon (from 2026-02-01, [mem:b])"]);
  });

  it("coexisting values stated in one session render as values seen, not as history", () => {
    const [line] = lines([fact("r", "state:pet", "Rex", { timestamp: `${day}T08:00:00.000Z`, session: "s", turn: 1 }),
      fact("n", "state:pet", "Luna", { timestamp: `${day}T08:00:00.000Z`, session: "s", turn: 2 })]);
    expect(line).toContain("values seen");
    expect(line).toContain("Rex");
    expect(line).toContain("Luna");
    expect(line).not.toContain("->");
  });

  it("a later negation of the apparent current value is appended", () => {
    const records = [fact("a", "state:city", "Paris", { timestamp: "2026-01-01T00:00:00.000Z" }), fact("b", "state:city", "London", { timestamp: "2026-02-01T00:00:00.000Z" }),
      fact("n", "state:city", "London", { timestamp: "2026-03-01T00:00:00.000Z", negated: true })];
    expect(lines(records)).toEqual(["Alice city: Paris (from 2026-01-01, [mem:a]) -> London (from 2026-02-01, [mem:b]) (later: no longer London, [mem:n])"]);
    // An older negation does not apply.
    const older = [fact("a", "state:city", "Paris", { timestamp: "2026-01-01T00:00:00.000Z" }), fact("b", "state:city", "London", { timestamp: "2026-02-01T00:00:00.000Z" }),
      fact("n", "state:city", "London", { timestamp: "2026-01-15T00:00:00.000Z", negated: true })];
    expect(lines(older)[0]).not.toContain("no longer");
  });

  it("an event list says it counts records, and the display cap says how many are shown", () => {
    const few = lines([fact("a", "read", "Dune", { event: true, timestamp: "2026-01-05T00:00:00.000Z" }), fact("b", "read", "Emma", { event: true, timestamp: "2026-02-05T00:00:00.000Z" })]);
    expect(few[0]).toContain("Alice read: 2 items listed from the records above (one event may appear twice)");
    expect(few[0]).not.toContain("showing");
    const many = Array.from({ length: 25 }, (_, i) => fact(`e${i}`, "read", `Book${i}`, { event: true, timestamp: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` }));
    const [line] = lines(many);
    expect(line).toContain("25 items listed from the records above (one event may appear twice)");
    expect(line).toContain("showing 20 of 25");
    expect(line).not.toContain("Book20");
  });
});

describe("buildDerivedNotes (d2fix2: per-session values seen, corrected-first ties)", () => {
  const lines = (records: MemoryRecord[]) => buildDerivedNotes(records)?.lines ?? [];
  const at = (day: string) => `${day}T10:00:00.000Z`;

  it("one mixed session is one step: the dated order between sessions survives (both pack orders)", () => {
    const paris = fact("a", "state:city", "Paris", { timestamp: at("2026-01-05"), session: "A", turn: 1 });
    const lyon = fact("x", "state:city", "Lyon", { timestamp: at("2026-05-05"), session: "s9", turn: 1 });
    const rome = fact("y", "state:city", "Rome", { timestamp: at("2026-05-05"), session: "s9", turn: 2 });
    const expected = ["Alice city: Paris (from 2026-01-05, [mem:a]) -> Lyon (from 2026-05-05, [mem:x]) / Rome (from 2026-05-05, [mem:y])"];
    expect(lines([paris, lyon, rome])).toEqual(expected);
    expect(lines([rome, lyon, paris])).toEqual(expected);
  });

  it("a mixed session earlier than a later value keeps its place before the arrow", () => {
    const records = [fact("a", "state:city", "Paris", { timestamp: at("2026-01-05"), session: "A", turn: 1 }),
      fact("b", "state:city", "Lyon", { timestamp: at("2026-01-05"), session: "A", turn: 2 }),
      fact("c", "state:city", "Rome", { timestamp: at("2026-05-05"), session: "B", turn: 1 })];
    expect(lines(records)).toEqual(["Alice city: Paris (from 2026-01-05, [mem:a]) / Lyon (from 2026-01-05, [mem:b]) -> Rome (from 2026-05-05, [mem:c])"]);
  });

  it("a same-instant correction with no turn index reads Paris -> Lyon in both pack orders", () => {
    const paris = fact("p", "state:city", "Paris", { timestamp: at("2026-06-01"), session: "s" });
    const lyon = fact("l", "state:city", "Lyon", { timestamp: at("2026-06-01"), session: "s", status: "corrected" });
    const expected = ["Alice city: Paris (from 2026-06-01, [mem:p]) -> Lyon (from 2026-06-01, [mem:l])"];
    expect(lines([paris, lyon])).toEqual(expected);
    expect(lines([lyon, paris])).toEqual(expected);
  });

  it("control: values stated together in the only session still render as values seen, dated or not", () => {
    const [dated] = lines([fact("r", "state:pet", "Rex", { timestamp: at("2026-06-01"), session: "s", turn: 1 }),
      fact("n", "state:pet", "Luna", { timestamp: at("2026-06-01"), session: "s", turn: 2 })]);
    expect(dated).toBe("Alice pet: values seen: Rex ([mem:r]), Luna ([mem:n])");
    const [undated] = lines([fact("r", "state:pet", "Rex", { session: "s", turn: 1 }), fact("n", "state:pet", "Luna", { session: "s", turn: 2 })]);
    expect(undated).toBe("Alice pet: values seen: Rex ([mem:r]), Luna ([mem:n])");
  });

  it("control: a correction with distinct turns keeps its order, and unorderable different-session values share a step", () => {
    const a = fact("a", "state:city", "Paris", { timestamp: at("2026-06-01"), session: "s", turn: 3 });
    const b = fact("b", "state:city", "Lyon", { timestamp: at("2026-06-01"), session: "s", turn: 4, status: "corrected" });
    expect(lines([b, a])).toEqual(["Alice city: Paris (from 2026-06-01, [mem:a]) -> Lyon (from 2026-06-01, [mem:b])"]);
    const [shared] = lines([fact("a", "state:city", "Paris", { timestamp: at("2026-06-01"), session: "s1" }), fact("b", "state:city", "Lyon", { timestamp: at("2026-06-01"), session: "s2" })]);
    expect(shared).not.toContain("->");
  });
});
