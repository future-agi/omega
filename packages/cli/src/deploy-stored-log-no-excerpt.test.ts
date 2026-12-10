// A failed local deploy whose entry file (omega.agent.json) is not valid JSON: neither the terminal lines the CLI prints nor the
// deploy log kept beside the record (revision-r<n>.log) may quote any byte of the parsed file, not the V8 excerpt of a short
// file and not the single character of "Unexpected token 'x'". The entries and the container output come from the real
// protected worker; only Docker and the container's HTTP surface are scripted. No daemon.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type DockerRunner, type LocalDockerDeployOptions } from "@omega/agent-server";
import { serveStartLines } from "./serve-command.js";
import { deployCommand } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ docker: undefined as DockerRunner | undefined }));
vi.mock("@omega/agent-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/agent-server")>();
  return { ...actual, deployLocalDocker: (opts: LocalDockerDeployOptions) => actual.deployLocalDocker({ ...opts, docker: seam.docker!, healthTimeoutMs: 5000 }) };
});

type Fake = { readonly docker: DockerRunner; readonly fetch: (url: string) => Response };
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "demo", PREFIX = "private", MARKER = "M1286X", TOKEN = "t".repeat(48);
const BAD_ENTRY = `{"a":${MARKER}}`;
let base: string, root: string;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "omega-stored-log-"));
  root = path.join(base, "project");
  const home = path.join(base, "home");
  mkdirSync(home);
  cpSync(FIXTURE, root, { recursive: true });
  // Without a manifest the root omega.agent.json is the project's one JSON entry, and it is the bad file.
  rmSync(path.join(root, "omega.studio.json"));
  writeFileSync(path.join(root, "omega.agent.json"), BAD_ENTRY);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });

/** What a container serving this project would print and answer, taken from the real protected worker. */
async function realContainerOutput() {
  const stderr: string[] = [];
  const write = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; }) as never);
  const handle = await startAgentServer({ projectPath: root, host: "127.0.0.1", port: 0, token: TOKEN, studio: false, storePath: path.join(base, "serve.sqlite") });
  try {
    write.mockRestore();
    const response = await fetch(`${handle.url}/studio/v1/entries`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(200);
    const entries = await response.json() as { entries: { id: string; loadError?: { message: string } | null }[] };
    expect(entries.entries.some((entry) => entry.loadError != null)).toBe(true);
    const stdout = serveStartLines(handle, { token: TOKEN, source: "env" } as never).join("\n");
    return { entries, stdout, stderr: stderr.join("") };
  } finally {
    write.mockRestore();
    await handle.close();
  }
}

describe("failed local deploy with an invalid omega.agent.json", () => {
  it("STORED-LOG-NO-EXCERPT: the terminal lines and the kept revision log name the file and reason, never the file's bytes", async () => {
    const captured = await realContainerOutput();
    const { fakeDocker } = await vi.importActual<{ fakeDocker: (options: { name: string; prefix: string }) => Fake }>(
      "../../agent-server/src/deploy/testing/local-docker-fixture.js");
    const fake = fakeDocker({ name: NAME, prefix: PREFIX });
    // `docker logs` answers with what the real worker printed, and a stopped candidate reports the exit state a daemon would
    // (the fake leaves out FinishedAt); every other call is the stateful fake.
    seam.docker = async (args, options) => {
      if (args[0] === "logs") return { code: 0, stdout: captured.stdout, stderr: captured.stderr };
      if (args[0] === "container" && args[1] === "inspect" && args.includes("{{json .State}}")) {
        const state = await fake.docker(args, options);
        const exited = (JSON.parse(state.stdout) as { Running?: boolean }).Running === false;
        return exited ? { ...state, stdout: JSON.stringify({ Running: false, Status: "exited", ExitCode: 1, FinishedAt: "2026-01-01T00:00:00Z" }) } : state;
      }
      return fake.docker(args, options);
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/studio/v1/entries") ? Response.json(captured.entries) : fake.fetch(String(url))));

    const lines: string[] = [];
    const code = await deployCommand(["--local-docker", "--project", root, "--prefix", PREFIX, "--name", NAME],
      { env: {}, print: (line) => lines.push(line), printError: (line) => lines.push(line) });
    const terminal = lines.join("\n");
    expect(code, terminal).toBe(1);

    const REASON = "omega.agent.json is not valid JSON: JSON ";
    expect(terminal).toContain(REASON);
    expect(terminal).not.toContain(MARKER);
    expect(terminal).not.toContain("'M'");

    // The kept log is read the way `omega deploy logs` reads a failed revision's (not on the package's public surface).
    const { readRevisionLog } = await vi.importActual<{ readRevisionLog: (root: string, name: string, revision: number) => string[] | undefined }>(
      "../../agent-server/src/deploy/local-docker-buildlog.js");
    const kept = readRevisionLog(root, NAME, 1);
    expect(kept, "kept revision-r1.log").toBeDefined();
    const stored = kept!.join("\n");
    expect(stored).toContain(REASON);
    expect(stored).not.toContain(MARKER);
    expect(stored).not.toContain("'M'");
  });
});
