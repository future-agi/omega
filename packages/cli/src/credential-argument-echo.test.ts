import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createCliModelProvider } from "./cli-model-providers.js";
import { parseStrictFlags, refuseStrictFlags } from "./strict-flags.js";

// A refused argument was printed back. Every flag that takes the NAME of a variable holding a
// credential (--server-api-key-env, --api-key-env, omega deploy --secret, the os credential flags) refused an unset
// name by printing it, and a strict-flags refusal showed the token as typed, so a key passed in the wrong place
// reached the terminal and CI logs. A name is still shown; a value is not.

const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";

function thrown(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "(nothing thrown)";
}

describe("a refused credential argument is not printed back", () => {
  it("--api-key-env given the key itself is refused without printing it; a name is still shown", () => {
    const value = thrown(() => createCliModelProvider("groq", ["--model", "llama-3.1-8b-instant", "--api-key-env", KEY], {}));
    expect(value).toContain("failed the variable-name checks");
    expect(value).not.toContain(KEY);
    const named = thrown(() => createCliModelProvider("groq", ["--model", "llama-3.1-8b-instant", "--api-key-env", "GROQ_KEY_UNSET"], {}));
    expect(named).toBe("Missing GROQ_KEY_UNSET for the groq provider.");
  });

  it("no credential-name refusal in the CLI prints the raw argument", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const raw = /Environment variable \$\{(?:terminalSafeSingleLine\()?envName\)?\} is required|Missing \$\{apiKeyEnv\} for|--secret \$\{name\}: \$\{name\}|The credential in \$\{terminalSafeSingleLine\(envName\)\}|Invalid --pass-env value: \$\{name\}|--key-env \$\{name\} is not set|--seal-key-env \$\{variable\}:/;
    for (const file of [
      "cli-main.ts", "cli-model-providers.ts", "delegated-work-run-command.ts", "deploy-command.ts", "os-command.ts", "permissions-command.ts",
      "realtime-command.ts", "release-command.ts", "runtime-session-command.ts", "worker-runtime-command.ts", "workers-recovery-command.ts",
      "a2a-command.ts", "audit-command.ts", "subagent-env-policy.ts", "memory-portable-command.ts"
    ]) {
      expect(raw.test(readFileSync(path.join(here, file), "utf8")), file).toBe(false);
    }
  });

  it("a strict-flags refusal masks a key in the token, in the message and in --json", () => {
    const table = { command: "omega demo", valueFlags: ["--policy"], booleanFlags: ["--json"] };
    for (const args of [[`--api-key=${KEY}`], [`--json=${KEY}`], [`--token=hunter2-but-longer`]]) {
      const parsed = parseStrictFlags(args, table);
      expect(parsed.ok, args[0]).toBe(false);
      if (parsed.ok) continue;
      let json = "";
      refuseStrictFlags({ write(chunk: string) { json += chunk; } }, true, parsed);
      for (const shown of [parsed.message, JSON.stringify(parsed.problems), json]) {
        expect(shown, args[0]).not.toContain(KEY);
        expect(shown, args[0]).not.toContain("hunter2");
      }
    }
    // Tokens with no secret in them are shown as typed, as before.
    const plain = parseStrictFlags(["--json=false", "--polcy"], table);
    expect(plain.ok ? [] : plain.problems.map((problem) => problem.token)).toEqual(["--json=false", "--polcy"]);
  });
});
