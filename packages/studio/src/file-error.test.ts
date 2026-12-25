import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { StudioLocalTrace, studioTraceDirectory } from "./calls/local-trace.js";
import { LegacyStudioRuns } from "./runs/legacy-runs.js";

/** Made up, and of no shape that a masker knows, so only an error that quotes nothing leaves it out. */
const BROKEN = `{\n  "note": ${["zqv", "wkx", "jyp"].join("")}\n}`;
const PLACE = "is not valid JSON at line 2 column 11";
let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-studio-file-error-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const failure = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => "nothing was thrown",
    (error: Error) => String(error),
  );

it("a run's trace that is not valid JSON is named without its folder", async () => {
  const store = path.join(root, "studio.sqlite");
  mkdirSync(studioTraceDirectory(store), { recursive: true });
  writeFileSync(path.join(studioTraceDirectory(store), "run_1.json"), BROKEN);
  const said = await failure(StudioLocalTrace.forStore(store).read("run_1"));
  expect(said).toBe(`SyntaxError: run_1.json ${PLACE}`);
});

it("the runs of an older version are named without their folder", async () => {
  const file = path.join(root, "studio-runs.json");
  writeFileSync(file, BROKEN);
  const runs = LegacyStudioRuns.find(file)!;
  const expected = `SyntaxError: studio-runs.json ${PLACE}`;
  expect(await failure(runs.list())).toBe(expected);
  expect(await failure(runs.get("run_1"))).toBe(expected);
});
