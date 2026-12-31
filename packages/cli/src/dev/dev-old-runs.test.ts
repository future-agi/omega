// The old run file at the start of omega dev: read when it can be, left out with one line when it cannot.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  defineWorkflow,
  FileWorkflowRunStore,
  inputStep,
  outputStep,
} from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { oldRunFile } from "./dev-old-runs.js";

const dirs: string[] = [];
const folder = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-old-runs-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** An old run file with one run, encrypted with `key`. */
async function written(root: string, key: string): Promise<string> {
  vi.stubEnv("OMEGA_STORE_KEY", key);
  const file = path.join(root, "old-runs.json"),
    refund = defineWorkflow({
      id: "refund",
      name: "Refund",
      steps: [inputStep("in"), outputStep("out")],
    });
  const run = await createOmega().runWorkflow(refund, "INV-1");
  await new FileWorkflowRunStore(file).save({
    workflow: refund.workflow,
    input: { input: "INV-1" },
    run,
  });
  return file;
}

it("reads the file, and says nothing about a file that is not there", async () => {
  const root = folder(),
    print = vi.fn(),
    file = await written(root, "a".repeat(64));
  expect(await (await oldRunFile(file, root, print))!.list()).toHaveLength(1);
  expect(await oldRunFile(path.join(root, "none.json"), root, print)).toBeUndefined();
  expect(print).not.toHaveBeenCalled();
});

it("leaves out a file of another computer's key, with one line, and does not touch it", async () => {
  const root = folder(),
    print = vi.fn(),
    file = await written(root, "a".repeat(64)),
    before = readFileSync(file);
  vi.stubEnv("OMEGA_STORE_KEY", "b".repeat(64));
  expect(await oldRunFile(file, root, print)).toBeUndefined();
  expect(print).toHaveBeenCalledTimes(1);
  const line = String(print.mock.calls[0]![0]);
  expect(line).toMatch(
    /^The runs in the old run file old-runs\.json are left out, all others are there\. /,
  );
  expect(line).toContain("OMEGA_STORE_KEY");
  expect(line).toMatch(/move that file away\.$/);
  expect(line).not.toContain("b".repeat(64));
  expect(readFileSync(file)).toEqual(before);
});

it("leaves out a damaged file too", async () => {
  const root = folder(),
    print = vi.fn(),
    file = path.join(root, "old-runs.json");
  writeFileSync(file, "{ not json");
  expect(await oldRunFile(file, root, print)).toBeUndefined();
  expect(print).toHaveBeenCalledTimes(1);
});
