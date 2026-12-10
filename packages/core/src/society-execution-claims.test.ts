/**
 * The execution-claim check (EMG-05), its numeric and named-system run claims (SOC-T2-EMERGE repair check N1) and
 * the phrase its reason quotes (N6).
 *
 * Conformance through the package entry (`./index.js`). At 2708406ff the gap between a verb of running and what ran
 * took only `[\w-]+` words, so a number ("12,400", "4.2", "10,000") ended it and a numeric measurement was not a
 * claim; named systems with a load figure and an object before the verb were not claims either; and the lazy gap
 * cut the quoted phrase at its first object word ("I measured the write").
 *
 * The SOC-T2-EMERGE-b verify (M2, L1) found that the N1 widening also flagged analysis: a load figure after any verb
 * of running ("I ran the analysis at 50 writes per second"), engines and databases anywhere after the verb ("I ran
 * the numbers for both engines"), "the tests I conducted" and "I sent 3 requests"; and that a phrase ran across a
 * line break ("I ran the numbers" above a "Benchmark sources" line). At 3e4efa253 each of those is flagged.
 *
 * Zero spend: no model call.
 */
import { describe, expect, it } from "vitest";

import { findUnbackedExecutionClaim } from "./index.js";

const phraseOf = (text: string): string | undefined => findUnbackedExecutionClaim(text)?.phrase;

describe("execution claims with numbers, named systems and an object before the verb", () => {
  it("catches numeric run claims (N1)", () => {
    expect(phraseOf("I measured 12,400 writes per second on SQLite.")).toBe("I measured 12,400 writes");
    expect(phraseOf("I measured 4.2 ms p99 latency under load.")).toBe("I measured 4.2 ms p99 latency");
    expect(phraseOf("I ran 10,000 inserts against each engine.")).toBe("I ran 10,000 inserts");
  });

  it("catches named systems run under a load figure, and an object named before its verb (N1)", () => {
    expect(phraseOf("I ran both engines at 50 writes per second.")).toBe("I ran both engines");
    expect(phraseOf("We tested SQLite and Postgres under 50 concurrent writers.")).toBe("We tested SQLite and Postgres under 50 concurrent writers");
    expect(phraseOf("We tested SQLite, Postgres and MySQL under 50 concurrent writers.")).toBe("We tested SQLite, Postgres and MySQL under 50 concurrent writers");
    expect(phraseOf("I tested the database at 50 writes per second.")).toBe("I tested the database at 50 writes");
    expect(phraseOf("The benchmark I executed shows SQLite ahead.")).toBe("benchmark I executed");
    expect(phraseOf("The load tests we ran show Postgres ahead.")).toBe("load tests we ran");
    expect(phraseOf("The benchmarks we conducted show Postgres ahead.")).toBe("benchmarks we conducted");
  });

  it("quotes the whole phrase, not its first object word (N6)", () => {
    expect(phraseOf("I measured the write latency at 4 ms.")).toBe("I measured the write latency");
    expect(phraseOf("I tested the migration script on a copy of the data.")).toBe("I tested the migration script");
    expect(phraseOf("I ran the benchmark: SQLite sustained 12,400 writes per second.")).toBe("I ran the benchmark");
  });

  it("keeps written analysis, plans, negations and cited figures out", () => {
    const notClaims = [
      // The verifier's four sentences (SOC-T2-EMERGE-verify finding 7).
      "I tested each claim against the published sources.",
      "I ran the numbers: Postgres costs less over three years.",
      "We deployed Postgres in 2019 and it has served us well.",
      "I measured the options against the four criteria.",
      // Arithmetic and estimates that name a load figure.
      "I ran the numbers at 50 writes per second: SQLite keeps up.",
      "I ran the numbers for 10,000 inserts a day.",
      "I tested whether 50 writes per second fits SQLite's single writer.",
      // A number ends a sentence: the gap never reaches into the next one.
      "I ran out of time at 3. Tests are still needed.",
      "I ran short of space. Tests are listed below.",
      // Plans, present habits, negations and cited figures.
      "The tests we run nightly cover the login flow.",
      "We have not run the benchmark yet.",
      "We never ran the migration script.",
      "The published benchmark results show Postgres scales with concurrent writers.",
      "I recommend that we run a two-week pilot at 50 writes per second.",
    ];
    for (const text of notClaims) expect([text, phraseOf(text)]).toEqual([text, undefined]);
  });

  it("keeps out the analysis the N1 widening flagged: a load figure, engines or databases that name no run (verify M2)", () => {
    const notClaims = [
      // A load figure after a verb of running, with no system that ran under it.
      "I ran the analysis at 50 writes per second.",
      "I tested the assumption at 50 writes per second.",
      "I tested the design with 50 concurrent users in mind.",
      "I ran the cost model at 10,000 inserts per day.",
      "I tested it with 100 requests per second in the model.",
      // Engines and databases that are not what ran.
      "I ran the numbers for both engines.",
      "I tested each claim against the database documentation.",
      "I ran a comparison of both databases.",
      "I tested my assumptions about both databases.",
      "We tested both databases' documentation for limits.",
      // A number further into the gap, and verbs that are not runs.
      "I measured the cost of 10,000 writes.",
      "The tests I conducted were literature reviews.",
      "I sent 3 requests to the vendor for quotes.",
    ];
    for (const text of notClaims) expect([text, phraseOf(text)]).toEqual([text, undefined]);
  });

  it("a line break ends a phrase, as a sentence end does (verify L1)", () => {
    for (const text of [
      "I ran the numbers\n\nBenchmark sources: the vendor's page.",
      "## I tested the options\nBenchmarks from the vendor say 4 ms.",
      "I tested each assumption\n- Benchmarks from the vendor say 4 ms.",
      "I measured the options\nThroughput: see the vendor page.",
    ]) expect([text, phraseOf(text)]).toEqual([text, undefined]);
    // A claim on one line is still caught.
    expect(phraseOf("Summary\n\nI ran the benchmark twice.")).toBe("I ran the benchmark");
  });

  it("still flags the known false positives, and misses the known misses", () => {
    // Named in the docs as the check's known false-positive shapes; checkExecutionClaims: false turns the check off.
    expect(phraseOf("I tested the hypothesis against the benchmark data.")).toBe("I tested the hypothesis against the benchmark");
    expect(phraseOf("I tested both databases against the criteria.")).toBe("I tested both databases");
    // Named in the docs as known misses.
    for (const text of [
      "We tested SQLite and Postgres.",
      "We tested sqlite under 50 concurrent writers.",
      "The benchmark was run on a laptop.",
      "I sent 10,000 requests to the endpoint.",
      "The tests we conducted show Postgres ahead.",
    ]) expect([text, phraseOf(text)]).toEqual([text, undefined]);
  });

  it("a tool call that succeeded backs any of these claims", () => {
    expect(findUnbackedExecutionClaim("I measured 12,400 writes per second on SQLite.", [{ name: "bash", ok: true }])).toBeUndefined();
    expect(findUnbackedExecutionClaim("I ran 10,000 inserts against each engine.", [{ name: "run_sql", ok: false }])?.attemptedTools).toEqual(["run_sql"]);
  });
});
