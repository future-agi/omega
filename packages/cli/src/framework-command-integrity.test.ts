// Known issue #80, "Evidence files are trusted as given": `omega framework status` checks each receipt's
// sha256 digest instead of reading its `passed` field on trust. `omega framework check --json` records the
// digest; an edited receipt fails its command; a receipt with no digest is reported as unverified; and a
// file that claims to be a proof receipt but is not a valid one fails instead of counting as complete.
// --require-integrity fails a command whose receipt records no digest.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agent, agentStep, createFrameworkBundle, defineWorkflow, frameworkBundleToFiles, outputStep } from "@omega/core";
import { frameworkCommand, type FrameworkCommandIo } from "./framework-command.js";

async function run(args: string[]): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const io: FrameworkCommandIo = { stdout: { write(chunk: string): void { chunks.push(chunk); } } };
  const code = await frameworkCommand(args, io);
  return { code, out: chunks.join("") };
}

async function writeBundle(tmp: string): Promise<string> {
  const drafter = agent({ id: "integrity-drafter", name: "Integrity Drafter", instructions: "Draft.", memory: false });
  const reviewer = agent({ id: "integrity-reviewer", name: "Integrity Reviewer", instructions: "Review.", memory: false });
  const workflow = defineWorkflow({
    id: "integrity-review-flow",
    name: "Integrity Review Flow",
    steps: [
      agentStep("draft", drafter),
      agentStep("review", reviewer, { inputFrom: "nodes.draft.content" }),
      outputStep("final", { inputFrom: "nodes.review.content" })
    ]
  });
  const bundle = createFrameworkBundle({
    id: "integrity-bundle",
    name: "Integrity Bundle",
    agents: [drafter],
    workflows: [workflow],
    cases: [{ id: "smoke", input: "omega" }]
  });
  for (const file of frameworkBundleToFiles(bundle, { basePath: "dist/omega" })) {
    const diskPath = path.join(tmp, file.path);
    await mkdir(path.dirname(diskPath), { recursive: true });
    await writeFile(diskPath, `${JSON.stringify(file.content, null, 2)}\n`, "utf8");
  }
  return path.join(tmp, "dist", "omega", "omega.framework.json");
}

async function inBundle(body: (manifestPath: string, receiptPath: string) => Promise<void>): Promise<void> {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-integrity-"));
  const cwd = process.cwd();
  try {
    const manifestPath = await writeBundle(tmp);
    process.chdir(tmp);
    const initial = JSON.parse((await run(["status", manifestPath, "--json"])).out) as {
      status: { commands: { command: { produces: string[] } }[] };
    };
    const receiptPath = path.resolve(initial.status.commands[0]!.command.produces[0]!);
    await mkdir(path.dirname(receiptPath), { recursive: true });
    await body(manifestPath, receiptPath);
  } finally {
    process.chdir(cwd);
    await rm(tmp, { recursive: true, force: true });
  }
}

describe("omega framework status verifies receipts (known issue #80)", () => {
  it("records a digest in framework check --json and reports the receipt verified", async () => {
    await inBundle(async (manifestPath, receiptPath) => {
      const check = await run(["check", manifestPath, "--json"]);
      expect(check.code).toBe(0);
      expect(JSON.parse(check.out)).toMatchObject({ integrity: { algorithm: "sha256" } });
      await writeFile(receiptPath, check.out, "utf8");

      const status = JSON.parse((await run(["status", manifestPath, "--json"])).out);
      expect(status.status.commands[0]).toMatchObject({
        state: "complete",
        receipts: [expect.objectContaining({ passed: true, integrity: "verified" })]
      });
    });
  });

  it("fails the command whose receipt was edited after it was written", async () => {
    await inBundle(async (manifestPath, receiptPath) => {
      const check = JSON.parse((await run(["check", manifestPath, "--json"])).out) as { result: { files: number } };
      check.result.files += 1;
      await writeFile(receiptPath, `${JSON.stringify(check, null, 2)}\n`, "utf8");

      const result = await run(["status", manifestPath, "--json"]);
      expect(result.code).toBe(1);
      const status = JSON.parse(result.out);
      expect(status.status.commands[0]).toMatchObject({
        state: "failed",
        receipts: [expect.objectContaining({ passed: false, integrity: "mismatch" })]
      });

      const text = await run(["status", manifestPath]);
      expect(text.out).toMatch(/failed receipt: .*integrity mismatch/);
    });
  });

  it("reports a receipt with no digest as unverified, in JSON and in text", async () => {
    await inBundle(async (manifestPath, receiptPath) => {
      await writeFile(receiptPath, `${JSON.stringify({ action: "framework.check", result: { passed: true } }, null, 2)}\n`, "utf8");

      const status = JSON.parse((await run(["status", manifestPath, "--json"])).out);
      expect(status.status.commands[0].receipts[0]).toMatchObject({ passed: true, integrity: "unverified" });

      const text = await run(["status", manifestPath]);
      expect(text.out).toMatch(/unverified receipt: /);
    });
  });

  it("fails a file that claims to be a proof receipt but is not a valid one", async () => {
    await inBundle(async (manifestPath, receiptPath) => {
      await writeFile(receiptPath, `${JSON.stringify({ protocol: "omega-evidence-proof/v0", status: "passed" }, null, 2)}\n`, "utf8");

      const result = await run(["status", manifestPath, "--json"]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out).status.commands[0]).toMatchObject({
        state: "failed",
        receipts: [expect.objectContaining({ passed: false })]
      });
    });
  });

  it("fails a receipt with no digest under --require-integrity", async () => {
    await inBundle(async (manifestPath, receiptPath) => {
      await writeFile(receiptPath, `${JSON.stringify({ action: "framework.check", result: { passed: true } }, null, 2)}\n`, "utf8");

      const result = await run(["status", manifestPath, "--require-integrity", "--json"]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out).status.commands[0]).toMatchObject({
        state: "failed",
        receipts: [expect.objectContaining({ passed: false, integrity: "unverified" })]
      });

      const text = await run(["status", manifestPath, "--require-integrity"]);
      expect(text.code).toBe(1);
      expect(text.out).toMatch(/failed receipt: .*--require-integrity/);
    });
  });

  it("passes a verified receipt under --require-integrity", async () => {
    await inBundle(async (manifestPath, receiptPath) => {
      const check = await run(["check", manifestPath, "--json"]);
      await writeFile(receiptPath, check.out, "utf8");
      const result = await run(["status", manifestPath, "--require-integrity", "--json"]);
      expect(JSON.parse(result.out).status.commands[0]).toMatchObject({
        state: "complete",
        receipts: [expect.objectContaining({ passed: true, integrity: "verified" })]
      });
    });
  });
});
