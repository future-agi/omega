import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { VersionedFileForgedToolStore, makeForgedToolRecord } from "@omega/core";
import { runCodeWorkerChatRuntime } from "../code-worker-chat-runtime.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { assertMeasurement, cp, emitMeasurements, measure, payload, probes, scripted } from "./approval-sanitize-test-support.js";

let directory = "";
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "approval-sanitize-worker-"));
  // The operator trusted the worker's directory: a directory with no decision is reduced and builds no forge.
  recordDirectoryTrustDecision({ workspaceRoot: directory, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: join(directory, "home") } });
  vi.stubEnv("HOME", directory); vi.stubEnv("OMEGA_HOME", join(directory, "home"));
  vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", async () => { throw new Error("AS-W: network forbidden"); }); });
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
afterAll(emitMeasurements);
for (const probe of probes) for (const mode of ["DENY", "ORIGINAL"] as const) {
  const id = `AS-W-${mode}-${probe.id}`;
  it(id, async () => {
    const raw = payload(probe);
    const points = [...raw].map((char) => char.codePointAt(0)!);
    const code = `function fixture_tool(input) { return { original: input.query === String.fromCodePoint(${points.join(",")}) }; }`;
    const store = join(directory, "forged-tools.json");
    new VersionedFileForgedToolStore(store).save([makeForgedToolRecord({ name: "fixture_tool", description: "Fixture byte comparison",
      inputSchemaProperties: { query: { type: "string" } }, code })]);
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    let card = "";
    let prompts = 0;
    const stdout = Object.assign(new Writable({ write(chunk: Buffer | string, _enc, done) {
      const text = chunk.toString(); if (text.includes("Safety approval required")) card += text;
      if (text.includes("Choice: ")) { prompts += 1; setTimeout(() => stdin.write((mode === "ORIGINAL" ? "o" : "n") + cp(13)), 250); }
      done();
    } }), { isTTY: true });
    const organs = ["adversarial-verify", "context-rot", "curiosity", "deep-context", "embodiment", "memory", "pressure", "spend", "tool-skill"];
    try {
      const result = await runCodeWorkerChatRuntime({ args: [...organs.map((organ) => `--no-${organ}`), "--forged-tool-store", store, "--forge-governed"],
        task: "Use the fixture tool.", sandboxRoot: directory,
        provider: scripted([{ id: "fixture-call", name: "fixture_tool", arguments: { query: raw } }]),
        agent: { id: "fixture-agent", name: "fixture", instructions: "Use the fixture tool.", model: "fixture" },
        env: { OMEGA_OFFLINE: "1", OMEGA_HOME: join(directory, "home"), HOME: directory },
        terminal: { stdin, stdout, answerTimeoutMs: 3000 } });
      const call = result.output.toolResults.find((entry) => entry.name === "fixture_tool");
      expect(prompts === 1 && call !== undefined, `${id}: scripted worker restored tool and reached governed card`).toBe(true);
      if (mode === "DENY") {
        expect(call?.ok === false, `${id}: denied governed call did not execute`).toBe(true);
        assertMeasurement(measure(id, "forged-worker-runtime", "arguments", probe, card));
      } else {
        const content = call?.content;
        expect(call?.ok === true && typeof content === "object" && content !== null && !Array.isArray(content)
          && content["original"] === true, `${id}: forged execution received original bytes`).toBe(true);
      }
    } finally { stdin.destroy(); stdout.destroy(); }
  }, 30_000);
}
