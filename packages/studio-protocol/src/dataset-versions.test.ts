import { describe, expect, it } from "vitest";
import {
  formatStudioDatasetVersion,
  parseStudioDatasetVersion,
  parseStudioExperimentCreate,
  StudioProtocolError
} from "./index.js";

describe("dataset version protocol helpers", () => {
  it("parses positive integers and v-prefixed strings and formats canonical labels", () => {
    expect(parseStudioDatasetVersion(1)).toBe(1);
    expect(parseStudioDatasetVersion(42)).toBe(42);
    expect(parseStudioDatasetVersion("1")).toBe(1);
    expect(parseStudioDatasetVersion("v1")).toBe(1);
    expect(parseStudioDatasetVersion("v1024")).toBe(1024);
    expect(formatStudioDatasetVersion(1)).toBe("v1");
    expect(formatStudioDatasetVersion(12)).toBe("v12");
  });

  it("refuses non-positive, malformed, or non-integer dataset versions", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "", "v0", "0", "v-1", "v01", "01", "V1", "abc", null, {}]) {
      expect(() => parseStudioDatasetVersion(bad), JSON.stringify(bad)).toThrow(StudioProtocolError);
    }
  });

  it("accepts optional datasetVersion in experiment create requests and rejects invalid values", () => {
    expect(parseStudioExperimentCreate({ dataset: "orders", entry: "triage", datasetVersion: 3 })).toMatchObject({
      dataset: "orders",
      datasetVersion: 3,
      entry: "triage"
    });
    expect(parseStudioExperimentCreate({ dataset: "orders", entry: "triage", datasetVersion: "v2" })).toMatchObject({
      dataset: "orders",
      datasetVersion: 2,
      entry: "triage"
    });
    expect(parseStudioExperimentCreate({ dataset: "orders", entry: "triage" })).not.toHaveProperty("datasetVersion");
    expect(() => parseStudioExperimentCreate({ dataset: "orders", entry: "triage", datasetVersion: 0 })).toThrow(StudioProtocolError);
    expect(() => parseStudioExperimentCreate({ dataset: "orders", entry: "triage", datasetVersion: "bad" })).toThrow(StudioProtocolError);
  });
});
