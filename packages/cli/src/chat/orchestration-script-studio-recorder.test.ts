/**
 * The Studio recorder for chat orchestration-script runs (orchestration-script-studio-recorder.ts): the run title
 * taken from the script's first comment line, the opt-in setting (OMEGA_RUNS_SERVER + OMEGA_RUNS_TOKEN_FILE), the
 * one-line notices for a half setting, a bad server URL and a refused token, and that a failing or slow Studio does
 * not change or delay the run. Requests go to a fake Studio; no model, provider or network is used.
 */
import type { JsonObject } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeLaneLauncher, RUN_A } from "./orchestration-script.test-helper.js";
import {
  BANNED_WORDS, RECORDING_ENV, SERVER, TOKEN, TOKEN_FILE, buildRecordingTool, expectBearer, fakeStudio, loadRecorderModule,
  makeRecorder, quiet, runUrl, settledRequests, toolContext
} from "./orchestration-script-studio-recorder.test-helper.js";

const SCRIPT = "// Check the answer with one agent\nreturn await agent('check-prompt');";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs SCRIPT twice through a tool built with `recorder` and returns both results. */
async function runTwice(recorder: unknown): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const callId of ["first-run", "second-run"]) {
    const tool = await buildRecordingTool({ launcher: new FakeLaneLauncher(), permissionMode: "full-access", studioRecorder: recorder });
    results.push(await tool.execute({ script: SCRIPT }, toolContext(callId)));
  }
  return results;
}

async function baseline(): Promise<unknown> {
  const tool = await buildRecordingTool({ launcher: new FakeLaneLauncher(), permissionMode: "full-access" });
  return await tool.execute({ script: SCRIPT }, toolContext("baseline-run"));
}

describe("orchestrationScriptRunTitle", { timeout: 30_000 }, () => {
  it.each([
    ["// Find the first 20 primes\nreturn 1;", "Find the first 20 primes"],
    ["# Hash comment title\nreturn 1;", "Hash comment title"],
    ["/* Block comment title */\nreturn 1;", "Block comment title"],
    [" * Star line title\nreturn 1;", "Star line title"],
    ["\n   \n  // Indented title after blank lines\nreturn 1;", "Indented title after blank lines"],
    ["// Windows line ending\r\nreturn 1;", "Windows line ending"]
  ])("takes the first non-empty line when it is a comment: %j", async (script, title) => {
    const { orchestrationScriptRunTitle } = await loadRecorderModule();
    expect(orchestrationScriptRunTitle(script)).toBe(title);
  });

  it.each([
    { script: "return 1;", label: "a statement" },
    { script: "return 1; // trailing comment", label: "a statement with a trailing comment" },
    { script: "const a = 1;\n// A comment on the second line", label: "a comment after the first non-empty line" },
    { script: "//\nreturn 1;", label: "an empty comment" },
    { script: "", label: "an empty script" },
    { script: "   \n\n", label: "blank lines only" }
  ])("falls back to \"Orchestration script\" for $label", async ({ script }) => {
    const { orchestrationScriptRunTitle } = await loadRecorderModule();
    expect(orchestrationScriptRunTitle(script)).toBe("Orchestration script");
  });

  it("removes control characters and keeps one line", async () => {
    const { orchestrationScriptRunTitle } = await loadRecorderModule();
    const title = orchestrationScriptRunTitle("// Bell\u0007 and escape\u001b[31m red\u0000 title\nreturn 1;");
    expect(title).toMatch(/^Bell/u);
    expect(title).not.toMatch(/[\u0000-\u001f\u007f]/u);
  });

  it("clips a long comment to 120 characters at a word", async () => {
    const { orchestrationScriptRunTitle } = await loadRecorderModule();
    const title = orchestrationScriptRunTitle(`// ${"alpha ".repeat(40)}\nreturn 1;`);
    expect(title.length).toBeLessThanOrEqual(120);
    expect(title.length).toBeGreaterThan(60);
    const words = title.replace(/(…|\.\.\.)$/u, "").trimEnd().split(" ");
    expect(words.every((word: string) => word === "alpha")).toBe(true);
  });

  it("masks secret-looking text in the title", async () => {
    const { orchestrationScriptRunTitle } = await loadRecorderModule();
    const secret = ["ghp", "_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");
    const title = orchestrationScriptRunTitle(`// Rotate ${secret} before release\nreturn 1;`);
    expect(title).toMatch(/^Rotate /u);
    expect(title).not.toContain(secret);
    expect(title).not.toContain("aB3dE5fG7hJ9kL1mN3pQ5");
  });
});

describe("createOrchestrationScriptStudioRecorder setting", { timeout: 30_000 }, () => {
  it("returns null and reads, prints and sends nothing when OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE are both unset", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const harness = await makeRecorder({ env: {} });
    expect(harness.recorder).toBeNull();
    const expected = await baseline();
    expect(await runTwice(harness.recorder)).toEqual([expected, expected]);
    await quiet();
    expect(harness.studio.requests).toHaveLength(0);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(harness.notices).toEqual([]);
    expect(harness.reads).toEqual([]);
  });

  it.each([
    { label: "only OMEGA_RUNS_SERVER", env: { OMEGA_RUNS_SERVER: SERVER }, named: "OMEGA_RUNS_TOKEN_FILE" },
    { label: "only OMEGA_RUNS_TOKEN_FILE", env: { OMEGA_RUNS_TOKEN_FILE: TOKEN_FILE }, named: "OMEGA_RUNS_SERVER" },
    { label: "an http server that is not loopback", env: { OMEGA_RUNS_SERVER: "http://studio.example.test", OMEGA_RUNS_TOKEN_FILE: TOKEN_FILE }, named: "OMEGA_RUNS_SERVER" },
    { label: "a server that is not a URL", env: { OMEGA_RUNS_SERVER: "studio at port 4555", OMEGA_RUNS_TOKEN_FILE: TOKEN_FILE }, named: "OMEGA_RUNS_SERVER" }
  ])("with $label: one notice line naming $named, recording off, results the same", async ({ env, named }) => {
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const harness = await makeRecorder({ env });
    const expected = await baseline();
    expect(await runTwice(harness.recorder)).toEqual([expected, expected]);
    await quiet();
    expect(harness.studio.requests).toHaveLength(0);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(harness.notices).toHaveLength(1);
    const [notice] = harness.notices;
    expect(notice).toContain(named);
    expect(notice).not.toContain("\n");
    expect(notice).not.toContain(TOKEN);
    expect(notice).not.toMatch(BANNED_WORDS);
  });

  it("accepts an https server and sends the runs there", async () => {
    const server = "https://studio.example.test";
    const harness = await makeRecorder({ env: { OMEGA_RUNS_SERVER: server, OMEGA_RUNS_TOKEN_FILE: TOKEN_FILE } });
    expect(harness.recorder).not.toBeNull();
    const tool = await buildRecordingTool({ launcher: new FakeLaneLauncher(), permissionMode: "full-access", studioRecorder: harness.recorder });
    await tool.execute({ script: SCRIPT }, toolContext("https-run"));
    const requests = await settledRequests(harness.studio, 4);
    expect(requests[0]).toMatchObject({ method: "PUT", url: runUrl(RUN_A, server) });
    expect(harness.notices).toEqual([]);
  });

  it("reads the token file once per session and sends the token only as the bearer header", async () => {
    const harness = await makeRecorder({ env: RECORDING_ENV });
    await runTwice(harness.recorder);
    const requests = await settledRequests(harness.studio, 8);
    expect(requests).toHaveLength(8);
    expect(harness.reads).toEqual([TOKEN_FILE]);
    expectBearer(requests);
    for (const request of requests) expect(`${request.url}\n${request.body ?? ""}`).not.toContain(TOKEN);
    expect(harness.notices).toEqual([]);
  });
});

describe("createOrchestrationScriptStudioRecorder failures", { timeout: 30_000 }, () => {
  it.each([401, 403])("a %i from Studio prints one notice naming OMEGA_RUNS_TOKEN_FILE with a next step, then sends nothing more", async (status) => {
    const expected = await baseline();
    const studio = fakeStudio({ kind: "status", status });
    const harness = await makeRecorder({ studio });
    expect(await runTwice(harness.recorder)).toEqual([expected, expected]);
    await quiet(150);
    expect(studio.requests).toHaveLength(1);
    expect(studio.requests[0]).toMatchObject({ method: "PUT", url: runUrl(RUN_A) });
    expect(harness.notices).toHaveLength(1);
    const [notice] = harness.notices;
    expect(notice).toContain("OMEGA_RUNS_TOKEN_FILE");
    expect(notice).toContain(String(status));
    expect(notice).toContain(SERVER);
    expect(notice).toMatch(/Next: /u);
    expect(notice).not.toContain("\n");
    expect(notice).not.toContain(TOKEN);
    expect(notice).not.toMatch(BANNED_WORDS);
  });

  it.each([
    { label: "a refused connection", mode: { kind: "reject" } as const },
    { label: "a 500 answer", mode: { kind: "status", status: 500 } as const }
  ])("swallows $label: the results are the same and at most one notice line is printed", async ({ mode }) => {
    const expected = await baseline();
    const studio = fakeStudio(mode);
    const harness = await makeRecorder({ studio });
    expect(await runTwice(harness.recorder)).toEqual([expected, expected]);
    await quiet(300);
    // Two runs of four requests each, every request tried at most twice.
    expect(studio.requests.length).toBeGreaterThan(0);
    expect(studio.requests.length).toBeLessThanOrEqual(16);
    expect(harness.notices.length).toBeLessThanOrEqual(1);
    for (const notice of harness.notices) {
      expect(notice).not.toContain("\n");
      expect(notice).not.toContain(TOKEN);
      expect(notice).not.toMatch(BANNED_WORDS);
    }
  });

  it("does not wait for a Studio that does not answer", async () => {
    const expected = await baseline();
    const studio = fakeStudio({ kind: "hang" });
    const harness = await makeRecorder({ studio });
    const tool = await buildRecordingTool({ launcher: new FakeLaneLauncher(), permissionMode: "full-access", studioRecorder: harness.recorder });
    const started = Date.now();
    const result = await tool.execute({ script: SCRIPT }, toolContext("hang-run")) as JsonObject;
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(result).toEqual(expected);
    expect(result).toMatchObject({ ok: true, status: "done" });
    expect(studio.requests.length).toBeGreaterThan(0);
  });
});
