// `omega hub run`: keyless by default (live switch removed, runner preload loaded); `--live` checks
// keys by name, never prints a value, and passes the model and the call cap to the child.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { spawnCapture } from "./hub-runner.js";
import { captureIo, makeEntry, tempHub } from "./hub-test-support.js";

const SECRET = "sk-test-should-never-print-0002";
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function recordSpawn() {
  const calls: { args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  return { calls, spawn: async (args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => (calls.push({ args, ...options }), 0) };
}

describe("omega hub run", () => {
  it("runs keyless under the runner preload, without the live switch, and prints the caption first", async () => {
    const { calls, spawn } = recordSpawn();
    const { io, text } = captureIo({ spawn, env: { OMEGA_LIVE_MODEL: "openai:gpt-4o-mini", OPENAI_API_KEY: SECRET } });
    expect(await hubCommand(["run", "cafe-chat-page", "--", "--serve"], io)).toBe(0);
    expect(text()).toMatch(/^Keyless run of cafe-chat-page\. Scripted models play the agents/);
    const [call] = calls;
    expect(call?.env.OMEGA_LIVE_MODEL).toBeUndefined();
    expect(call?.args.join(" ")).toMatch(/scripts\/hub\/preload\.mjs .*main\.ts --serve$/);
    expect(call?.cwd.endsWith(path.join("hub", "cafe-chat-page"))).toBe(true);
    expect(text()).not.toContain(SECRET);
  });

  it("really runs an entry keyless, with the source folder named in OMEGA_HUB_FILES", async () => {
    const { io, text } = captureIo({ spawn: async (args, options) => {
      const run = await spawnCapture(args, { ...options, env: { ...options.env, NODE_NO_WARNINGS: "1" }, timeoutMs: 60_000 });
      io.stdout?.(run.output);
      return run.code ?? 1;
    } });
    expect(await hubCommand(["run", "omega-coding-skills"], io)).toBe(0);
    expect(text()).toContain("8 skills for coding agents that write Omega code:");
    expect(text()).toContain("Every SKILL.md names its folder and says when to use it.");
  });

  it("runs live only on a listed model, prints key names as set, and never a value", async () => {
    const { calls, spawn } = recordSpawn();
    const { io, text } = captureIo({ spawn, env: { OPENAI_API_KEY: SECRET } });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "openai:gpt-4o-mini"], io)).toBe(0);
    expect(text()).toContain("  OPENAI_API_KEY  set\n");
    expect(text()).toContain("Live run on openai:gpt-4o-mini, at most 4 model calls, billed to your account.");
    expect(text()).not.toContain(SECRET);
    const [call] = calls;
    expect(call?.env.OMEGA_LIVE_MODEL).toBe("openai:gpt-4o-mini");
    expect(call?.env.OMEGA_HUB_MAX_CALLS).toBe("4");
    expect(call?.args.join(" ")).toContain("scripts/hub/live-preload.mjs");
    expect(call?.args.join(" ")).not.toContain("scripts/hub/preload.mjs");
  });

  it("stops with exit 2 when a key is missing or the model is not listed", async () => {
    const missing = captureIo({ spawn: recordSpawn().spawn });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "anthropic:claude-sonnet-4-6"], missing.io)).toBe(2);
    expect(missing.text()).toContain("ANTHROPIC_API_KEY  missing  (The café agent's model on Anthropic; get it at https://console.anthropic.com/settings/keys)");
    const unlisted = captureIo({ spawn: recordSpawn().spawn });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "groq:llama-3.3-70b"], unlisted.io)).toBe(2);
    expect(unlisted.text()).toContain("is not written for groq:llama-3.3-70b");
  });

  // --any-model used to warn "trying anyway" and then refuse with exit 2 for every vendor the manifest does
  // not list ("lists no key for groq models, so there is no key to check"), so the flag could never run one.
  it("with --any-model runs a vendor the entry does not list, checking the key Omega's own route for it reads", async () => {
    const { calls, spawn } = recordSpawn();
    const { io, text } = captureIo({ spawn, env: { GROQ_API_KEY: SECRET } });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "groq:openai/gpt-oss-20b", "--any-model"], io)).toBe(0);
    expect(text()).toContain("Warning: cafe-chat-page was not written for groq:openai/gpt-oss-20b");
    expect(text()).toContain("Keys for groq:openai/gpt-oss-20b:\n  GROQ_API_KEY  set\n");
    expect(text()).toContain("Live run on groq:openai/gpt-oss-20b, at most 4 model calls, billed to your account.");
    expect(text()).not.toContain(SECRET);
    expect(calls[0]?.env.OMEGA_LIVE_MODEL).toBe("groq:openai/gpt-oss-20b");
    expect(calls[0]?.env.OMEGA_HUB_MAX_CALLS).toBe("4");

    const xai = recordSpawn();
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "xai:grok-4.20-0309-non-reasoning", "--any-model"], captureIo({ spawn: xai.spawn, env: { XAI_API_KEY: SECRET } }).io)).toBe(0);
    expect(xai.calls).toHaveLength(1);
  });

  it("with --any-model still stops with exit 2 when the key Omega knows the vendor reads is missing", async () => {
    const missing = recordSpawn();
    const run = captureIo({ spawn: missing.spawn });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "groq:openai/gpt-oss-20b", "--any-model"], run.io)).toBe(2);
    expect(run.text()).toContain("  GROQ_API_KEY  missing  (needed by this model)\n");
    expect(run.text()).toContain("Not run: set GROQ_API_KEY in your shell or an --env-file, then run it again.");
    expect(missing.calls).toHaveLength(0);
  });

  it("with --any-model runs a vendor whose credentials Omega cannot name (Bedrock), saying it checked none", async () => {
    const { calls, spawn } = recordSpawn();
    const { io, text } = captureIo({ spawn });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "bedrock:amazon.nova-lite-v1:0", "--any-model"], io)).toBe(0);
    expect(text()).toContain("Omega cannot name the key bedrock models read, so it checks none; the run fails if their route finds no credentials.");
    expect(calls[0]?.env.OMEGA_LIVE_MODEL).toBe("bedrock:amazon.nova-lite-v1:0");
  });

  it("with --any-model runs a local vendor that needs no key, and does not call it billed", async () => {
    const { calls, spawn } = recordSpawn();
    const { io, text } = captureIo({ spawn });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "ollama:qwen2.5:3b", "--any-model"], io)).toBe(0);
    expect(text()).toContain("ollama models need no key.");
    expect(text()).toContain("Live run on ollama:qwen2.5:3b, at most 4 model calls, on a local server.");
    expect(text()).not.toContain("billed");
    expect(calls[0]?.env.OMEGA_LIVE_MODEL).toBe("ollama:qwen2.5:3b");
  });

  it("reads key names from --env-file and hands the file to the child, never echoing it", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    writeFileSync(path.join(hub.work, "keys.env"), `OPENAI_API_KEY=${SECRET}\n`);
    const { calls, spawn } = recordSpawn();
    const { io, text } = captureIo({ spawn, cwd: hub.work });
    expect(await hubCommand(["run", "cafe-chat-page", "--live", "openai:gpt-4o-mini", "--env-file", "keys.env"], io)).toBe(0);
    expect(text()).toContain("OPENAI_API_KEY  set");
    expect(text()).not.toContain(SECRET);
    expect(calls[0]?.args).toContain(`--env-file=${path.join(hub.work, "keys.env")}`);
    expect(JSON.stringify(calls[0]?.env)).not.toContain(SECRET);
  });

  it("asks before running a community entry", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    makeEntry(hub.hubDir, "their-agent", "agent");
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    const offTty = captureIo({ env, spawn: recordSpawn().spawn });
    expect(await hubCommand(["run", "their-agent"], offTty.io)).toBe(2);
    expect(offTty.text()).toContain("This runs code from the Omega checkout (hub/their-agent) (by @octocat) on your machine.");
    const declined = captureIo({ env, isTty: true, confirm: async () => false, spawn: recordSpawn().spawn });
    expect(await hubCommand(["run", "their-agent"], declined.io)).toBe(1);
    const yes = recordSpawn();
    expect(await hubCommand(["run", "their-agent", "--yes"], captureIo({ env, spawn: yes.spawn }).io)).toBe(0);
    expect(yes.calls).toHaveLength(1);
  });

  it("prefers your copy in ./<id> and exits 3 for an unknown id", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    makeEntry(hub.work, "local-copy", "agent", "future-agi");
    const { calls, spawn } = recordSpawn();
    const own = captureIo({ cwd: hub.work, spawn, env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["run", "local-copy", "--yes"], own.io)).toBe(0);
    expect(calls[0]?.cwd).toBe(path.join(hub.work, "local-copy"));
    expect(await hubCommand(["run", "nowhere-entry"], captureIo().io)).toBe(3);
  });

  it("runs the copy add --dir recorded in the lock, and says which copy ran", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    makeEntry(hub.hubDir, "lock-entry", "agent", "future-agi");
    const { calls, spawn } = recordSpawn();
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    expect(await hubCommand(["add", "lock-entry", "--dir", "my-agent"], captureIo({ cwd: hub.work, env }).io)).toBe(0);
    const run = captureIo({ cwd: hub.work, env, spawn });
    expect(await hubCommand(["run", "lock-entry", "--yes"], run.io)).toBe(0);
    expect(calls[0]?.cwd).toBe(path.join(hub.work, "my-agent"));
    expect(run.text()).toContain("Running your copy ./my-agent.");
  });

  it("keeps keys out of a keyless entry, and gives its Node children the runner preload", async () => {
    const { calls, spawn } = recordSpawn();
    const { io } = captureIo({ spawn, env: { OPENAI_API_KEY: SECRET, SOME_SERVICE_TOKEN: SECRET, AWS_PROFILE: "x", OMEGA_VERTEX_CREDS: "/x", KEEP_ME: "1" } });
    expect(await hubCommand(["run", "cafe-chat-page"], io)).toBe(0);
    const env = calls[0]?.env ?? {};
    expect(Object.keys(env)).not.toEqual(expect.arrayContaining(["OPENAI_API_KEY"]));
    for (const name of ["OPENAI_API_KEY", "SOME_SERVICE_TOKEN", "AWS_PROFILE", "OMEGA_VERTEX_CREDS"]) expect(env[name]).toBeUndefined();
    expect(env.KEEP_ME).toBe("1");
    expect(env.NODE_OPTIONS).toContain("scripts/hub/preload.mjs");
  });
});
