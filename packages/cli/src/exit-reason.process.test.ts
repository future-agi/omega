// Failed commands of the built CLI: which events are in the local queue afterwards? Nothing is sent: the only
// address is a closed port of this machine, and a preload answers every model call locally.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FAKE_KEY = ["sk", "fake", "exit-reason", "0000"].join("-");
const PRIVATE_WORDS = "zebrawords";
let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-exit-reason-"));
  const spec = { id: "walk", name: "Walk", instructions: PRIVATE_WORDS, model: "openai:gpt-5.4" };
  writeFileSync(path.join(scratch, "agent.json"), JSON.stringify(spec));
  writeFileSync(path.join(scratch, `${PRIVATE_WORDS}-broken.json`), "{ not json");
  writeFileSync(
    path.join(scratch, `${PRIVATE_WORDS}-invalid.json`),
    JSON.stringify({ id: PRIVATE_WORDS }),
  );
  writeFileSync(
    path.join(scratch, "preload.mjs"),
    `const status = Number(process.env.FAKE_STATUS);
globalThis.fetch = async () => {
  if (status === 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  return new Response(JSON.stringify({ error: { message: "${PRIVATE_WORDS}" } }), { status, headers: { "content-type": "application/json" } });
};
`,
  );
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface StoredEvent {
  readonly uuid: string;
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

/** The waiting events. The background sender may delete a file meanwhile, or hold an event in two while it joins them. */
function queuedEvents(folder: string): StoredEvent[] {
  const events = new Map<string, StoredEvent>();
  try {
    for (const name of readdirSync(folder)) {
      if (!name.startsWith("telemetry-queue.json") || name.includes(".tmp.")) continue;
      for (const item of JSON.parse(readFileSync(path.join(folder, name), "utf8")) as StoredEvent[])
        events.set(item.uuid, item);
    }
  } catch {
    // not there yet, or gone: the caller looks again
  }
  return [...events.values()];
}

async function failed(args: readonly string[], env: Readonly<Record<string, string>> = {}) {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(
    process.execPath,
    ["--import", path.join(scratch, "preload.mjs"), CLI, ...args],
    {
      cwd: scratch,
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, "omega"),
        OMEGA_BRAIN_DIR: path.join(home, "brain"),
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
        OMEGA_POSTHOG_HOST: "http://127.0.0.1:9",
        NODE_NO_WARNINGS: "1",
        FAKE_STATUS: "401",
        ...env,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  let events: StoredEvent[] = [];
  for (let tries = 0; tries < 100 && !events.some((e) => e.event === "cli_invoked"); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    events = queuedEvents(path.join(home, "omega"));
  }
  const invoked = events.find((item) => item.event === "cli_invoked")?.properties;
  return {
    code,
    stderr,
    queue: JSON.stringify(events),
    crashes: events.filter((item) => item.event === "cli_crash").length,
    said: [invoked?.["failure_reason"], invoked?.["http_status"]],
  };
}

const RUN = ["run", "--spec", "agent.json", "--input", PRIVATE_WORDS];
const OPENAI = [...RUN, "--backend", "openai", "--model", "gpt-5.4"];
const CHAT = ["chat", "--backend", "openai", "--model", "gpt-5.4", PRIVATE_WORDS];
const UNKNOWN_ID = `subagent_${PRIVATE_WORDS}`;

describe("the usage data of a command that failed", () => {
  it.each<
    [string, readonly string[], Record<string, string>, number, string, number | undefined, string]
  >([
    [
      "a spec that is not there",
      ["run", "--spec", `${PRIVATE_WORDS}.json`, "--input", "hi"],
      {},
      1,
      "file_not_found",
      undefined,
      "cannot read the agent spec",
    ],
    [
      "a spec that is not JSON",
      ["run", "--spec", `${PRIVATE_WORDS}-broken.json`, "--input", "hi"],
      {},
      1,
      "invalid_spec",
      undefined,
      "is not valid JSON",
    ],
    [
      "a spec that is not valid",
      ["run", "--spec", `${PRIVATE_WORDS}-invalid.json`, "--input", "hi"],
      {},
      1,
      "invalid_spec",
      undefined,
      "Invalid AgentSpec",
    ],
    [
      "a refused key",
      OPENAI,
      { OPENAI_API_KEY: FAKE_KEY },
      1,
      "refused_by_vendor",
      401,
      "refused the key",
    ],
    [
      "a vendor that cannot be reached",
      OPENAI,
      { OPENAI_API_KEY: FAKE_KEY, FAKE_STATUS: "0" },
      1,
      "network",
      undefined,
      "Could not reach",
    ],
    ["no key", OPENAI, {}, 1, "no_key", undefined, "No API key for openai"],
    ["no provider for the model", RUN, {}, 1, "no_provider", undefined, "no provider for model"],
    ["a flag that does not exist", [...RUN, `--${PRIVATE_WORDS}`], {}, 2, "usage", undefined, ""],
    [
      "replay without an id",
      ["subagent", "replay"],
      {},
      1,
      "usage",
      undefined,
      "Usage: omega subagent replay",
    ],
    [
      "replay of an unknown id",
      ["subagent", "replay", UNKNOWN_ID],
      {},
      1,
      "usage",
      undefined,
      `Unknown subagent session: ${UNKNOWN_ID}`,
    ],
    [
      "delegated work from an unknown id",
      ["delegated-work", "from-subagent", UNKNOWN_ID],
      {},
      1,
      "usage",
      undefined,
      `Unknown subagent session: ${UNKNOWN_ID}`,
    ],
    [
      "an invalid spec for another command",
      ["contract", "--spec", `${PRIVATE_WORDS}-invalid.json`],
      {},
      1,
      "invalid_spec",
      undefined,
      "Invalid AgentSpec",
    ],
    [
      "a workflow that is not valid",
      ["workflow", "validate", `${PRIVATE_WORDS}-invalid.json`],
      {},
      1,
      "check_failed",
      undefined,
      "",
    ],
    [
      "a chat message refused by the vendor",
      CHAT,
      { OPENAI_API_KEY: FAKE_KEY },
      1,
      "refused_by_vendor",
      401,
      "",
    ],
    ["a chat with no key", CHAT, {}, 1, "no_key", undefined, ""],
    [
      "a chat with a flag that does not exist",
      ["chat", `--${PRIVATE_WORDS}`],
      {},
      1,
      "usage",
      undefined,
      "",
    ],
    [
      "setup for a vendor that does not exist",
      ["setup", "--provider", PRIVATE_WORDS],
      {},
      2,
      "usage",
      undefined,
      "",
    ],
  ])(
    "%s",
    async (_name, args, env, exitCode, reason, httpStatus, shown) => {
      const run = await failed(args, env);
      expect(run.code, run.stderr).toBe(exitCode);
      expect(run.stderr).toContain(shown);
      expect(run.said, run.stderr).toEqual([reason, httpStatus]);
      expect(run.crashes).toBe(0);
      expect(run.queue).not.toContain(PRIVATE_WORDS);
      expect(run.queue).not.toContain(FAKE_KEY);
    },
    60_000,
  );

  it("says nothing about a reason when the command worked", async () => {
    const run = await failed(["runs", "list"]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.said).toEqual([undefined, undefined]);
  }, 60_000);
});
