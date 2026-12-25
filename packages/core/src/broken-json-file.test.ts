import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readJsonFileOrQuarantine, readJsonFileSoft } from "./atomic-json-file.js";
import { FileCapabilityPackMutationJournal } from "./capability-packs.js";
import { parseJsonDocuments } from "./document-loaders.js";
import { FileTraceSink } from "./file-trace-sink.js";
import { loadProcessKernel, readJsonSync } from "./harness-os/runtime/index.js";
import { createInProcessReconciliationExecutor } from "./harness-os/work-agent/dataset-parsing.js";
import { FileLearningStore } from "./learning.js";
import { createFileCapabilityPlane } from "./unified-mind.js";
import { FileWorkflowChildCheckpointStore } from "./workflow-child-checkpoints.js";

/** No shape that a masker knows, so only an error that quotes nothing leaves it out. */
const VALUE = ["zqv", "wkx", "jyp"].join("");
const BROKEN = `{\n  "note": ${VALUE}\n}`;
const PLACE = "at line 2 column 11";

describe("the error about a broken JSON file", () => {
  let root = "";
  let file = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-broken-json-"));
    file = join(root, "a.json");
    writeFileSync(file, BROKEN);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const thrown = async (run: () => unknown): Promise<Error> => {
    try {
      await run();
    } catch (error) {
      return error as Error;
    }
    throw new Error("nothing was thrown");
  };
  it.each<readonly [string, () => unknown, readonly string[]]>([
    [
      "a store that is moved aside",
      () => readJsonFileOrQuarantine(file),
      ["a.json is corrupt (moved to", `not valid JSON ${PLACE}`],
    ],
    [
      "the learning store",
      () => new FileLearningStore(file).list(),
      [`a.json is not valid JSON ${PLACE}; it was left untouched`],
    ],
    [
      "the capability plane",
      () => createFileCapabilityPlane(file).all(),
      ["a.json", `not JSON ${PLACE}`],
    ],
    ["a document", () => parseJsonDocuments(BROKEN), [`Invalid JSON ${PLACE}`]],
    [
      "the checkpoints of a child workflow",
      () => new FileWorkflowChildCheckpointStore(file).childCheckpoints("run"),
      [`a.json is not valid JSON ${PLACE}`],
    ],
    ["a trace file", () => new FileTraceSink(file).list(), [`a.json is not valid JSON ${PLACE}`]],
    ["a runtime snapshot", () => readJsonSync(file), [`a.json is not valid JSON ${PLACE}`]],
    [
      "a process record",
      () => loadProcessKernel({ snapshotPath: file }),
      [`a.json is not valid JSON ${PLACE}`],
    ],
    [
      "a line of a document",
      () => parseJsonDocuments(`{}\n[${VALUE}]`, { jsonLines: true }),
      ["Invalid JSON at line 2"],
    ],
    [
      "a line of a dataset",
      () =>
        createInProcessReconciliationExecutor().parse(Buffer.from(`{"a": 1}\n[${VALUE}]`), "jsonl"),
      ["JSONL line 2 is not valid JSON"],
    ],
  ])("%s names the place and quotes nothing", async (_name, run, expected) => {
    const error = await thrown(run);
    const said = `${error.message}\n${JSON.stringify(error)}\n${String(error.cause)}`;
    for (const part of expected) expect(said).toContain(part);
    for (let at = 0; at + 4 <= VALUE.length; at += 1)
      expect(said).not.toContain(VALUE.slice(at, at + 4));
  });

  it("names the line of a capability-pack journal and quotes nothing", async () => {
    writeFileSync(file, `{"note": ${VALUE}}\n`);
    const { issues } = await new FileCapabilityPackMutationJournal(file).verify();
    const message = "Cannot parse capability-pack journal line 1";
    expect(issues).toContainEqual({ line: 1, code: "parse_error", message });
  });

  it("keeps the corruption for a caller that goes on", () => {
    const { value, corruption } = readJsonFileSoft(file);
    expect(value).toBeUndefined();
    expect(corruption?.message).toContain(`not valid JSON ${PLACE}`);
  });
});
