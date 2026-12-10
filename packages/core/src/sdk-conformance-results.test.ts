import { describe, expect, it } from "vitest";
import {
  OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL,
  omegaSdkConformanceDigest,
  omegaSdkConformancePassedFixtureIds,
  parseOmegaSdkConformanceResults,
  summarizeOmegaSdkConformanceResults
} from "./sdk-conformance-results.js";

const document = {
  protocol: OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL,
  kind: "conformance",
  language: "python",
  status: "passed",
  runner: "python tests/test_generated_client_conformance.py",
  generatedAt: "2026-09-02T00:00:00.000Z",
  fixturesDigest: "a".repeat(64),
  fixtures: [
    { id: "fixture-one", status: "passed" },
    { id: "fixture-two", status: "failed", detail: "path mismatch" }
  ]
};

describe("omega-sdk-conformance-results/v0", () => {
  it("parses a runner-produced document and keeps only passed fixtures as covered", () => {
    const parsed = parseOmegaSdkConformanceResults(document, "python.results.json");
    expect(parsed.language).toBe("python");
    expect(parsed.fixtures).toHaveLength(2);
    expect(omegaSdkConformancePassedFixtureIds(parsed)).toEqual(["fixture-one"]);
    expect(summarizeOmegaSdkConformanceResults(parsed)).toMatchObject({
      fixtures: 2,
      passedFixtures: 1,
      status: "passed"
    });
  });

  it("rejects anything that is not this protocol, and says which field is wrong", () => {
    expect(() => parseOmegaSdkConformanceResults("python:passed:3:ref", "asserted-string"))
      .toThrow(/must be a JSON object/);
    expect(() => parseOmegaSdkConformanceResults({ ...document, protocol: "something/else" }, "f.json"))
      .toThrow(/must declare protocol omega-sdk-conformance-results\/v0/);
    expect(() => parseOmegaSdkConformanceResults({ ...document, language: "" }, "f.json"))
      .toThrow(/must name a language/);
    expect(() => parseOmegaSdkConformanceResults({ ...document, status: "ok" }, "f.json"))
      .toThrow(/status must be passed or failed/);
    expect(() => parseOmegaSdkConformanceResults({ ...document, runner: undefined }, "f.json"))
      .toThrow(/must name the runner/);
  });

  it("refuses a conformance document that lists no executed fixtures", () => {
    expect(() => parseOmegaSdkConformanceResults({ ...document, fixtures: [] }, "f.json"))
      .toThrow(/must list the fixtures the runner executed/);
    // A quickstart run has no fixtures, so the same rule must not apply to it.
    const quickstart = parseOmegaSdkConformanceResults(
      { ...document, kind: "quickstart", fixtures: [] },
      "q.json"
    );
    expect(quickstart.kind).toBe("quickstart");
  });

  it("rejects a fixture entry with no id or an unknown status", () => {
    expect(() => parseOmegaSdkConformanceResults({ ...document, fixtures: [{ status: "passed" }] }, "f.json"))
      .toThrow(/is missing an id/);
    expect(() => parseOmegaSdkConformanceResults({ ...document, fixtures: [{ id: "x", status: "skipped" }] }, "f.json"))
      .toThrow(/must be passed or failed/);
  });

  it("digests bytes, so every language's runner can compute the same manifest digest", () => {
    expect(omegaSdkConformanceDigest("{\"fixtures\":[]}")).toMatch(/^[0-9a-f]{64}$/);
    expect(omegaSdkConformanceDigest("a")).not.toBe(omegaSdkConformanceDigest("b"));
    expect(omegaSdkConformanceDigest("same")).toBe(omegaSdkConformanceDigest(Buffer.from("same")));
  });
});
