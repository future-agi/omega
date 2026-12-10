import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { chatLaunchRefusal } from "../chat-command/tui-routing.js";
import { resolveWorkspaceTuiControllerSelection } from "./tui/workspace-controller.js";

const fault = vi.hoisted(() => ({ target: "", operation: "mkdir", hits: 0, error: undefined as NodeJS.ErrnoException | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      if (fault.operation === "mkdir" && String(args[0]) === fault.target) {
        fault.hits += 1;
        throw fault.error;
      }
      return actual.mkdir(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (fault.operation === "writeFile" && String(args[0]) === fault.target) {
        fault.hits += 1;
        throw fault.error;
      }
      return actual.writeFile(...args);
    }
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(fault, { target: "", operation: "mkdir", hits: 0, error: undefined });
});

it.each(["--workspace-title", "--title"])("G5-USER-R1-001 CHAT-LINE-005 inline flag-looking workspace titles remain valid: %s", (flag) => {
  for (const title of ["--incident-review", "-incident-review", "--", "--incident=review"]) {
    const args = ["--tui", "--workspace-server", "http://127.0.0.1:8787", `${flag}=${title}`];
    expect(chatLaunchRefusal(args, {})).toBeUndefined();
    expect(resolveWorkspaceTuiControllerSelection(args, {})?.options.title).toBe(title);
  }
});

it.each(["--workspace-title", "--title"])("G5-USER-R1-001 CHAT-LINE-005 empty inline and missing next-token values remain refused: %s", (flag) => {
  for (const suffix of [[`${flag}=`], [`${flag}=   `], [flag], [flag, "--json"], [flag, "   "]]) {
    const args = ["--tui", "--workspace-server", "http://127.0.0.1:8787", "--json", ...suffix];
    const refusal = chatLaunchRefusal(args, {});
    expect(refusal).toBeDefined();
    expect(JSON.parse(refusal!)).toMatchObject({ commandError: { reason: "missing-arguments", args: [flag] } });
  }
});

async function* lines(input: readonly string[]): AsyncIterable<string> { for (const line of input) yield line; }
async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), "g5-review-r3-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const output: string[] = [];
  let requests = 0;
  const provider: ModelProvider = {
    id: "g5-fixture", supports: ["text"],
    async generate() { requests += 1; return { content: "fixture reply" }; }
  };
  return { root, requests: () => requests, text: () => output.join(""),
    run: (input: readonly string[], json: boolean) => chatCommand(
      ["--classic", "--lean", "--no-learning", "--no-learned-skills", "--model", "g5-fixture", "--session", "g5-review", ...(json ? ["--json"] : [])],
      { workspace: root, provider, isTty: false, color: false, env,
        memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
        stdout: { write(value) { output.push(typeof value === "string" ? value : Buffer.from(value).toString("utf8")); return true; } }, stdin: lines(input) })
  };
}

const nativeCases = ["mkdir", "writeFile"].flatMap((operation) => [false, true].map((json) => ({ operation, json })));
it.each(nativeCases)("G5-USER-R1-002 CHAT-LINE-002 retains native $operation diagnostic and failed path json=$json", async ({ operation, json }) => {
  const h = await harness();
  const destination = path.join(h.root, "locked", "nested", "transcript.md");
  const failedPath = operation === "mkdir" ? path.join(h.root, "locked") : destination;
  const syscall = operation === "mkdir" ? "mkdir" : "open";
  const diagnostic = `EACCES: permission denied, ${syscall} '${failedPath}'`;
  Object.assign(fault, {
    operation, target: operation === "mkdir" ? path.dirname(destination) : destination,
    error: Object.assign(new Error(diagnostic), { code: "EACCES", syscall, path: failedPath })
  });
  await expect(h.run(["fixture task", "/export locked/nested/transcript.md", "/export recovered.md", "/status --json", "/exit"], json)).resolves.toBe(0);
  expect(fault.hits).toBe(1);
  expect(h.requests()).toBe(1);
  expect(await readFile(path.join(h.root, "recovered.md"), "utf8")).toContain("fixture reply");
  const nonempty = h.text().split("\n").filter((line) => line.trim() !== "");
  const selected = json ? nonempty : nonempty.filter((line) => line.startsWith("{"));
  for (const line of selected) expect(() => JSON.parse(line)).not.toThrow();
  const rows = selected.map((line) => JSON.parse(line) as Record<string, any>);
  expect(rows.some((row) => row.status?.turns === 1)).toBe(true);
  if (json) {
    expect(rows.find((row) => row.export?.ok === false)?.export).toMatchObject({
      ok: false, reason: "EACCES", diagnostic, path: "locked/nested/transcript.md", absolutePath: destination,
      writes: false, writeState: "not-started", modelTurn: false
    });
    expect(rows.some((row) => row.export?.ok === true && row.export?.writes === true)).toBe(true);
  } else {
    expect(h.text()).toContain("Could not export transcript.");
    expect(h.text()).toContain(destination);
    expect(h.text()).toContain(diagnostic);
  }
}, 30_000);
