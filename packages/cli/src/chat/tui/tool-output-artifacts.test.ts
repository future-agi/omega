import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeToolOutputFile } from "./tool-output-artifacts.js";

describe("the file a long tool output is saved to", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  const save = (toolId: string) => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "omega-tool-output-"));
    folders.push(folder);
    return writeToolOutputFile(path.join(folder, "tool-output"), "session-1", toolId, "the output");
  };

  it("is named after the call, without dashes at either end", () => {
    expect(save("call_1")?.artifactId).toMatch(/^call_1-[0-9a-f]{8}-/u);
    expect(save("--call--1--")?.artifactId).toMatch(/^call--1-[0-9a-f]{8}-/u);
    expect(save("---")?.artifactId).toMatch(/^item-[0-9a-f]{8}-/u);
  });

  it("is written without a wait whatever the id of the call", () => {
    const before = process.cpuUsage();
    const saved = save(`call${"-".repeat(100_000)}1`);
    const used = process.cpuUsage(before);
    expect(readFileSync(saved!.outputPath, "utf8")).toBe("the output");
    expect((used.user + used.system) / 1000).toBeLessThan(1_500);
  });
});
