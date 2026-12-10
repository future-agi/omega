import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { modelCommand } from "./model-command.js";

// `omega model smoke-suite --api-key-env <the key itself>` wrote the key into credentialRefs and skipReason, the --out
// and --suite-out receipts and the saved proof receipts. A value that is not shaped like a variable name is now
// refused, unshown, before any check runs or any file is written. Every request goes to an injected fetch.

const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

async function run(args: readonly string[]): Promise<{ readonly message: string; readonly output: string; readonly fetches: number }> {
  let output = "";
  let fetches = 0;
  let message = "";
  try {
    await modelCommand(args, {
      stdout: { write(chunk: string) { output += chunk; } },
      env: {},
      fetch: (async () => {
        fetches += 1;
        return new Response("{}", { status: 500 });
      }) as typeof fetch
    });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  return { message, output, fetches };
}

describe("model smoke never writes a key passed as --api-key-env", () => {
  it("smoke-suite refuses it before any check runs or any file is written, and the key is in no output or file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-smoke-key-"));
    try {
      const outs = ["--out", path.join(dir, "out.json"), "--suite-out", path.join(dir, "suite.json"), "--proof-store", path.join(dir, "proof.json")];
      const result = await run(["smoke-suite", "--provider", "chat-completions", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--api-key-env", KEY, ...outs, "--json"]);
      expect(result.message).toBe("omega model smoke-suite: --api-key-env takes the name of the variable that holds the key. Each suite-file apiKeyEnv takes a variable name too. 1 value fails the variable-name checks (not shown), so no checks run and nothing is written.");
      expect(`${result.message}${result.output}`).not.toContain(KEY);
      expect(result.fetches).toBe(0);
      expect(await filesUnder(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a suite file's check with the key as apiKeyEnv is refused the same way", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-smoke-key-"));
    try {
      const suiteFile = path.join(dir, "suite-config.json");
      await writeFile(suiteFile, JSON.stringify({ id: "s", checks: [{ provider: "chat-completions", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKeyEnv: KEY }] }));
      const result = await run(["smoke-suite", "--suite", suiteFile, "--out", path.join(dir, "out.json"), "--json"]);
      expect(result.message).toBe("omega model smoke-suite: --api-key-env takes the name of the variable that holds the key. Each suite-file apiKeyEnv takes a variable name too. 1 value fails the variable-name checks (not shown), so no checks run and nothing is written.");
      expect(`${result.message}${result.output}`).not.toContain(KEY);
      expect(result.fetches).toBe(0);
      expect(await filesUnder(dir)).toEqual([suiteFile]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("counts two distinct invalid suite-file apiKeyEnv values without requests or output files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-smoke-key-plural-"));
    try {
      const suiteFile = path.join(dir, "suite-config.json");
      const otherKey = `${KEY}_SECOND`;
      await writeFile(suiteFile, JSON.stringify({
        id: "s",
        checks: [KEY, otherKey].map((apiKeyEnv, index) => ({
          id: `check-${String(index)}`,
          provider: "chat-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          model: "m",
          apiKeyEnv
        }))
      }));
      const result = await run([
        "smoke-suite", "--suite", suiteFile,
        "--out", path.join(dir, "out.json"),
        "--suite-out", path.join(dir, "suite.json"),
        "--proof-store", path.join(dir, "proof.json"), "--json"
      ]);
      expect(result.message).toBe("omega model smoke-suite: --api-key-env takes the name of the variable that holds the key. Each suite-file apiKeyEnv takes a variable name too. 2 values fail the variable-name checks (not shown), so no checks run and nothing is written.");
      expect(`${result.message}${result.output}`).not.toContain(KEY);
      expect(`${result.message}${result.output}`).not.toContain(otherKey);
      expect(result.fetches).toBe(0);
      expect(await filesUnder(dir)).toEqual([suiteFile]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("smoke refuses it too, before any request", async () => {
    const result = await run(["smoke", "--provider", "chat-completions", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--api-key-env", KEY, "--json"]);
    expect(result.message).toBe("omega model smoke: --api-key-env takes the name of the variable that holds the key. 1 value fails the variable-name checks (not shown), so no checks run and nothing is written.");
    expect(`${result.message}${result.output}`).not.toContain(KEY);
    expect(result.fetches).toBe(0);
  });

  it("a variable name still runs as before: an unset one is skipped, and the files hold only its name", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-smoke-key-"));
    try {
      const suiteOut = path.join(dir, "suite.json");
      const result = await run(["smoke-suite", "--provider", "chat-completions", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--api-key-env", "OMEGA_SMOKE_TEST_KEY_UNSET", "--suite-out", suiteOut, "--json"]);
      expect(result.message).toBe("");
      const written = await readFile(suiteOut, "utf8");
      expect(written).toContain("OMEGA_SMOKE_TEST_KEY_UNSET");
      expect(written).toContain("skipped");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
