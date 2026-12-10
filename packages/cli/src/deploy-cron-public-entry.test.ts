import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const PROCESS_TIMEOUT_MS = 30_000;
const TOKEN = "dummy-cron-public-entry-token-0123456789abcdef";
const PRIVATE_CONTENT = "cron-file-contents-must-stay-private";
const exec = promisify(execFile);

interface SeenRequest {
  readonly method: string;
  readonly url: string;
  body: string;
}
interface Outcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
interface Fixture {
  readonly dir: string;
  readonly url: string;
  readonly seen: SeenRequest[];
  run(flag: "--input" | "--metadata", file: string): Promise<Outcome>;
}

// Deterministic local HTTP fixture; no source-module imports or fetch mocks. The
// subprocess exercises dist/index.js, including its hardened public entry point.
async function withFixture(check: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-public-entry-"));
  const seen: SeenRequest[] = [];
  const server = createServer((request, response) => {
    const item: SeenRequest = { method: request.method ?? "", url: request.url ?? "", body: "" };
    seen.push(item); // Count even requests whose body never finishes.
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { item.body += chunk; });
    request.on("end", () => {
      if (item.method === "GET" && item.url === "/studio/v1/info") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ server: { name: "omega serve" } }));
      } else if (item.method === "PATCH" && item.url === "/studio/v1/crons/cron_x") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          id: "cron_x", schedule: "@daily", timezone: "UTC", entry: "main", threadId: null,
          paused: false, nextRunAt: "2030-01-02T00:00:00.000Z", lastRunAt: null,
          lastRunId: null, lastSkippedAt: null, createdAt: "2030-01-01T00:00:00.000Z",
          createdBy: "sha256:0123456789ab"
        }));
      } else {
        response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "not_found", message: "route not found" } }));
      }
    });
  });
  try {
    const home = path.join(dir, "home");
    await mkdir(home);
    const tokenFile = path.join(dir, "token");
    await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      OMEGA_HOME: path.join(dir, "omega-home"),
      OMEGA_BRAIN_DIR: path.join(dir, "brain"),
      TMPDIR: dir,
      OMEGA_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1"
    };
    await check({
      dir, url, seen,
      async run(flag, file) {
        const outcome = await new Promise<Outcome>((resolve) => {
          // Async execution lets this process answer HTTP requests. SIGKILL also
          // bounds a regression that blocks synchronously while opening a FIFO.
          execFile(process.execPath, [CLI, "deploy", "cron", "update", "cron_x", "--url", url, "--token-file", tokenFile, flag, `@${file}`], {
            cwd: dir, env, encoding: "utf8", timeout: PROCESS_TIMEOUT_MS, killSignal: "SIGKILL"
          }, (error, stdout, stderr) => {
            const failed = error as (Error & { code?: unknown; killed?: boolean }) | null;
            resolve({
              code: failed === null ? 0 : failed.killed === true || typeof failed.code !== "number" ? null : failed.code,
              stdout, stderr
            });
          });
        });
        expect(outcome.stdout).not.toContain(TOKEN);
        expect(outcome.stderr).not.toContain(TOKEN);
        return outcome;
      }
    });
  } finally {
    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function expectRefusal(outcome: Outcome, seen: SeenRequest[], flag: string): void {
  expect(outcome.code).toBe(2);
  expect(outcome.stdout).toBe("");
  expect(outcome.stderr).toContain(`${flag} @file`);
  expect(outcome.stderr).toContain("regular file");
  expect(seen).toEqual([]);
}

async function checkOversized(flag: "--input" | "--metadata"): Promise<void> {
  await withFixture(async (fixture) => {
    const file = path.join(fixture.dir, "oversized.json");
    const json = JSON.stringify({ privateValue: PRIVATE_CONTENT });
    // Valid object JSON for either flag: exactly 1 MiB + 2 bytes, not a parse error.
    const contents = json + " ".repeat(1_048_578 - Buffer.byteLength(json));
    expect(Buffer.byteLength(contents)).toBe(1_048_578);
    await writeFile(file, contents);
    const outcome = await fixture.run(flag, file);
    expectRefusal(outcome, fixture.seen, flag);
    expect(outcome.stderr).toContain("1 MiB");
    for (const output of [outcome.stdout, outcome.stderr]) {
      expect(output).not.toContain(PRIVATE_CONTENT);
      expect(output).not.toContain("privateValue");
      expect(output).not.toContain(file);
    }
  });
}

describe("deploy cron JSON file bounds through the built public entry", { timeout: 45_000 }, () => {
  it("refuses an oversized --input @file before any request without leaking its contents", async () => {
    await checkOversized("--input");
  });

  it("refuses an oversized --metadata @file before any request without leaking its contents", async () => {
    await checkOversized("--metadata");
  });

  it("refuses a directory passed as --input @file before any request", async () => {
    await withFixture(async (fixture) => {
      const directory = path.join(fixture.dir, "input-directory");
      await mkdir(directory);
      expectRefusal(await fixture.run("--input", directory), fixture.seen, "--input");
    });
  });

  it("refuses a FIFO passed as --input @file without blocking or making any request", async (context) => {
    await withFixture(async (fixture) => {
      const fifo = path.join(fixture.dir, "input.fifo");
      try {
        await exec("mkfifo", [fifo], { timeout: 5_000 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          context.skip(); // Only skip when the mkfifo utility is unavailable.
          return;
        }
        throw error;
      }
      expectRefusal(await fixture.run("--input", fifo), fixture.seen, "--input");
    });
  });

  it("accepts a small --input @file and sends exactly one PATCH carrying its JSON input", async () => {
    await withFixture(async (fixture) => {
      const file = path.join(fixture.dir, "input.json");
      const input = { message: "small cron input", count: 2, enabled: false };
      await writeFile(file, JSON.stringify(input));
      const outcome = await fixture.run("--input", file);
      expect(outcome.code).toBe(0);
      expect(outcome.stderr).toBe("");
      expect(outcome.stdout).toContain(`Updated cron cron_x on ${fixture.url}.`);
      // One request mutates the cron; a /studio/v1/info read, if any, changes nothing.
      expect(fixture.seen.map(({ method, url }) => `${method} ${url}`).filter((line) => line !== "GET /studio/v1/info")).toEqual([
        "PATCH /studio/v1/crons/cron_x"
      ]);
      const patches = fixture.seen.filter(({ method }) => method === "PATCH");
      expect(patches).toHaveLength(1);
      expect(JSON.parse(patches[0]!.body)).toEqual({ input });
    });
  });
});
