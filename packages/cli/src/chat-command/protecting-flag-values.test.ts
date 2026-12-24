import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { limitsNotInForce } from "./protecting-flag-values.js";
import { maybeRunChatTui } from "./tui-routing.js";

/** The real launch path with a fresh home: what the person sees, the exit code, and whether a turn ran. */
const scratch = mkdtempSync(path.join(tmpdir(), "omega-protecting-flags-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

function freshEnv(): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: path.join(home, "brain"),
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  for (const name of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"] as const)
    vi.stubEnv(name, env[name]!);
  return env;
}

async function launch(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<{ readonly code: number; readonly text: string }> {
  const chunks: string[] = [];
  const code = await chatCommand(args, {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    isTty: false,
    color: false,
    env: { ...freshEnv(), ...env },
    workspace: mkdtempSync(path.join(scratch, "ws-")),
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
  });
  return { code, text: chunks.join("") };
}

describe("chat flags that protect a session or set a limit", () => {
  const quiet = async (run: (said: () => string) => Promise<void>): Promise<void> => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await run(() =>
        err.mock.calls
          .splice(0)
          .map(([chunk]) => String(chunk))
          .join(""),
      );
    } finally {
      err.mockRestore();
    }
  };

  it(
    "a protection followed by a word that starts with - is refused by name, with what it takes",
    () =>
      quiet(async (said) => {
        for (const [flag, takes, example] of [
          [
            "--sandbox-network",
            "full, allowlist (or egress), or off (or none)",
            "--sandbox-network off",
          ],
          [
            "--sandbox-egress-allowlist",
            "host names",
            "--sandbox-network allowlist --sandbox-egress-allowlist registry.npmjs.org",
          ],
          [
            "--permission-profile",
            "readonly, safe-dev, ci-strict, auto-edit, full-access, or the name of a saved profile",
            "--permission-profile readonly",
          ],
        ] as const) {
          for (const words of [
            [flag, "-1"],
            [flag, "-p"],
            ["--session", "s1", flag, "-1"],
            ["--continue", flag, "-1"],
            [flag, "-1", ...example.split(" ")],
          ]) {
            said();
            expect(await launch(["--backend", "echo", ...words, "hello"]), words.join(" ")).toEqual(
              { code: 2, text: "" },
            );
            const text = said();
            expect(text).toContain(`omega chat did not start: ${flag} has no value`);
            expect(text).toContain(`${flag} takes ${takes}`);
            expect(text).toContain(`Write it like this: ${example}. Or leave the flag out.\n`);
          }
          const json = await launch(["--backend", "echo", "--json", flag, "-1", "hello"]);
          expect(json.code, flag).toBe(2);
          expect(JSON.parse(json.text)).toEqual({
            ok: false,
            error: expect.stringContaining(`${flag} takes ${takes}`) as string,
          });
          // The full-screen route, before it mounts.
          expect(
            await maybeRunChatTui(["--tui", flag, "-1"], {
              stdout: { write: () => true },
              env: freshEnv(),
            }),
          ).toBe(2);
        }
      }),
    60_000,
  );

  it(
    "a limit with a value it cannot use runs as without it, and one stderr line says that it is not in force",
    () =>
      quiet(async (said) => {
        for (const [flag, takes, without, values] of [
          [
            "--token-budget",
            "a number of tokens above 0",
            "no budget, or for the one your config sets",
            ["-1", "-p", "0", "5k"],
          ],
          [
            "--cost-budget-usd",
            "a number of US dollars above 0",
            "no budget, or for the one your config sets",
            ["-1", "0", "$5"],
          ],
          [
            "--max-output-tokens",
            "a whole number of 1 or more",
            "the usual length",
            ["-1", "0", "1.5"],
          ],
          ["--max-retries", "a number of 0 or more", "the usual count", ["-1", "none"]],
        ] as const) {
          for (const value of values) {
            for (const words of [
              [flag, value],
              [flag, value, flag, "7"],
            ]) {
              const result = await launch(["--backend", "echo", ...words, "hello"]);
              expect(result.code, words.join(" ")).toBe(0);
              expect(result.text).toContain("Echo: hello");
              expect(result.text).not.toContain("in force");
              const lines = said()
                .split("\n")
                .filter((line) => line.includes("NOT in force"));
              expect(lines, words.join(" ")).toEqual([
                expect.stringContaining(`omega chat: ${flag} is NOT in force: it takes ${takes}`),
              ]);
              expect(lines[0]).toContain(`Leave the flag out for ${without}.`);
            }
          }
          const json = await launch(["--backend", "echo", "--json", flag, "-1", "hello"]);
          expect(json.code).toBe(0);
          expect(JSON.parse(json.text)).toMatchObject({ turn: 1, input: "hello" });
          expect(said()).toContain(`${flag} is NOT in force`);
          for (const words of [
            [flag, "7"],
            [flag, "7", flag, "-1"],
          ]) {
            expect((await launch(["--backend", "echo", ...words, "hello"])).code).toBe(0);
            expect(said(), words.join(" ")).not.toContain("NOT in force");
          }
        }
        expect((await launch(["--backend", "echo", "--max-retries", "0", "hello"])).code).toBe(0);
        expect(said()).not.toContain("NOT in force");
      }),
    90_000,
  );

  it(
    "a flag that refused such a value itself still does, with the same exit code",
    () =>
      quiet(async (said) => {
        for (const [flag, code] of [
          ["--max-budget-usd", 2],
          ["--verify-gate", 2],
          ["--timeout", 2],
        ] as const) {
          expect((await launch(["--backend", "echo", flag, "-1", "hello"])).code, flag).toBe(code);
          expect(said()).toContain(flag);
        }
        await expect(launch(["--backend", "echo", "--max-turns", "-1", "hello"])).rejects.toThrow(
          "--max-turns needs a whole number of rounds >= 1",
        );
      }),
    60_000,
  );

  it("a flag with no value keeps its exit code and JSON, and the usage ends with what the flag takes", async () => {
    for (const [flag, takes] of [
      ["--sandbox-network", "full, allowlist"],
      ["--sandbox-egress-allowlist", "host names"],
      ["--permission-profile", "readonly"],
      ["--token-budget", "a number of tokens"],
      ["--cost-budget-usd", "a number of US dollars"],
      ["--max-output-tokens", "a whole number"],
      ["--max-retries", "a number of 0 or more"],
      ["--max-budget-usd", "a number of US dollars"],
      ["--max-turns", "a whole number"],
      ["--verify-gate", "on or off"],
      ["--trust-directory", "trusted or reduced"],
      ["--timeout", "a duration"],
    ] as const) {
      for (const words of [
        ["hello", flag],
        [flag, "--no-learning", "hello"],
      ]) {
        const plain = await launch(["--backend", "echo", ...words]);
        expect(plain.code, words.join(" ")).toBe(1);
        expect(plain.text.trimEnd().split("\n").at(-1)).toContain(
          `omega chat did not start: ${flag} takes ${takes}`,
        );
        const json = await launch(["--backend", "echo", "--json", ...words]);
        expect(json.code).toBe(1);
        expect(JSON.parse(json.text)).toMatchObject({
          commandError: { reason: "missing-arguments", args: [flag] },
        });
      }
    }
  }, 60_000);

  it("the profile names a refusal lists are the ones there are", () =>
    quiet(async () => {
      const unknown = await launch([
        "--backend",
        "echo",
        "--permission-profile",
        "no-such-profile",
        "hello",
      ]);
      const names = /Available profiles: ([^.]+)\./u.exec(unknown.text)![1]!.split(", ").sort();
      expect(names).toEqual(["auto-edit", "ci-strict", "full-access", "readonly", "safe-dev"]);
    }));

  it("a value of OMEGA_MAX_OUTPUT_TOKENS that cannot be used gets one line, and the chat runs as before", () =>
    quiet(async (said) => {
      const line =
        "omega chat: OMEGA_MAX_OUTPUT_TOKENS is NOT in force: it takes a whole number of 1 or more, or off. Write it like this: OMEGA_MAX_OUTPUT_TOKENS=4096. Leave it out for the usual length.\n";
      const result = await launch(["--backend", "echo", "hello"], {
        OMEGA_MAX_OUTPUT_TOKENS: "8k",
      });
      expect(result.code, result.text).toBe(0);
      expect(result.text).toContain("Echo: hello");
      expect(said().split(line)).toHaveLength(2);
      const lines = (value: string, args: readonly string[] = []) =>
        limitsNotInForce(args, { OMEGA_MAX_OUTPUT_TOKENS: value });
      for (const value of ["abc", "8k", "-5", "5000.7"])
        expect(lines(value), value).toEqual([line]);
      for (const value of ["", "  ", "off", "None", "0", "4096", " 4096 "])
        expect(lines(value), value).toEqual([]);
      // The flag wins over the variable where its own value can be used.
      expect(lines("8k", ["--max-output-tokens", "4096"])).toEqual([]);
      expect(lines("8k", ["--max-output-tokens", "abc"])).toHaveLength(2);
      expect(limitsNotInForce([], {})).toEqual([]);
    }));

  it(
    "control: a protection with a value starts, any other flag is read as before, and prompt text is not a flag",
    () =>
      quiet(async (said) => {
        for (const words of [
          ["--sandbox-network", "full", "--no-learning"],
          ["--permission-profile", "readonly", "--no-learning"],
          ["--token-budget", "5000", "--no-learning"],
          ["--cost-budget-usd", "5", "--max-turns", "3"],
          ["--model", "-1"],
          ["--org", "-1"],
          ["--context-window", "-1"],
          ["--trust-directory", "-1"],
        ]) {
          const result = await launch(["--backend", "echo", ...words, "hello"]);
          expect(result.code, `${words.join(" ")}: ${result.text}`).toBe(0);
          expect(result.text).toContain("Echo: hello");
        }
        const prompt = await launch([
          "--backend",
          "echo",
          "--",
          "explain",
          "--sandbox-network",
          "-1",
          "--token-budget",
          "-1",
        ]);
        expect(prompt.text).toContain("Echo: explain --sandbox-network -1 --token-budget -1");
        expect(said()).not.toMatch(/NOT in force|did not start/u);
      }),
    60_000,
  );
});
