import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import { LocalSandbox } from "./sandbox.js";
import type { AgentSpec, JsonObject, JsonValue, ToolExecutionContext } from "./types.js";

/** A tool that shows only a part of a long output cuts it beside a secret, never inside one: half of a key looks like no key. */
const root = mkdtempSync(path.join(tmpdir(), "omega-cut-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const agent: AgentSpec = {
  id: "cut",
  name: "Cut",
  instructions: "x",
  model: "test",
  sandbox: { mode: "local" },
};
const usual = createFullAccessAgentToolkit().registry;
const short = createFullAccessAgentToolkit({ maxOutputChars: 500 }).registry;
async function call(
  name: string,
  input: JsonObject,
  redactToolResultSecrets = true,
  tools = usual,
) {
  const result = await tools.execute(name, input, {
    runId: "run",
    traceId: "trace",
    agent,
    sessionId: "session",
    sandbox: new LocalSandbox(root),
    redactToolResultSecrets,
  } as unknown as ToolExecutionContext);
  if (!result.ok) throw new Error(result.error);
  return result.content as Record<string, JsonValue>;
}

// Made up, and put together here so that no whole key stands in the file.
const BODY = "kP3vR8mZ1qT6xW9cY2bN5dF7gH4jL0sA8uE3oI6r";
const SECRETS: Record<string, readonly [string, string]> = {
  "a value behind its name": [`MISTRAL_API_KEY=${BODY}`, BODY],
  "a key with a prefix": [["sk", "ant", `api03-${BODY}`].join("-"), BODY],
  "a private key": [
    [
      "-----BEGIN",
      `PRIVATE KEY-----\n${`${BODY}${BODY.slice(0, 24)}\n`.repeat(12)}-----END`,
      "PRIVATE KEY-----",
    ].join(" "),
    BODY,
  ],
};
/** The longest part of `secret` that `text` shows, looked for in steps of eight characters. */
const shown = (text: string, secret: string): boolean =>
  Array.from({ length: secret.length - 7 }, (_, at) => secret.slice(at, at + 8)).some((part) =>
    text.includes(part),
  );

describe.each(Object.entries(SECRETS))(
  "%s at the place where a long output is cut",
  (_name, [text, secret]) => {
    const LENGTH = 30_000;
    /** One long line, or lines, of `length` characters. */
    const fill = (length: number, isLine: boolean) =>
      (isLine ? "ab, " : "a line of a log\n").repeat(length).slice(0, length - 1) +
      (isLine ? " " : "\n");
    const places = [2_000, 6_000, LENGTH - 4_000];
    const steps = Array.from({ length: 6 }, (_, step) =>
      Math.floor((text.length * (step + 0.5)) / 6),
    );

    it.each(["shell", "terminal_exec"])(
      "is not shown by %s, neither before nor behind the cut",
      async (tool) => {
        for (const place of places)
          for (const inside of steps)
            for (const isLine of [true, false]) {
              const start = place - inside;
              const doc = `${fill(start, isLine)}${text}${fill(LENGTH - start - text.length, isLine)}`;
              writeFileSync(path.join(root, "doc.txt"), doc);
              const result = await call(
                tool,
                tool === "shell"
                  ? { command: "cat doc.txt" }
                  : { command: "cat", args: ["doc.txt"] },
              );
              const model = JSON.stringify(screenToolResultSecrets(result).value);
              expect(
                shown(model, secret),
                `${String(place)} ${String(inside)} ${String(isLine)}`,
              ).toBe(false);
            }
      },
      120_000,
    );

    it("is left out whole, and what is left out can still be read", async () => {
      const start = 6_000 - Math.floor(text.length / 2);
      const doc = `${fill(start, true)}${text}${fill(LENGTH - start - text.length, true)}`;
      writeFileSync(path.join(root, "doc.txt"), doc);
      const { stdout, evidence } = await call("shell", { command: "cat doc.txt" });
      const head = String(stdout).slice(
        String(stdout).indexOf("]\n") + 2,
        String(stdout).indexOf("\n[… "),
      );
      expect(doc.startsWith(head)).toBe(true);
      expect(head.length).toBeLessThanOrEqual(6_000);
      expect(String(stdout)).toContain(`${String(LENGTH - head.length - 4_000)} chars omitted`);
      const saved = readFileSync(
        path.join(root, String((evidence as JsonObject).stdoutFile)),
        "utf8",
      );
      expect(saved.startsWith(head)).toBe(true);
      expect(shown(saved, secret)).toBe(false);
    });
  },
);

it("does not move the cut when the secrets are to be shown", async () => {
  const [text] = SECRETS["a value behind its name"]!;
  const doc = `${"ab, ".repeat(1_495)}${text}${", ab".repeat(6_000)}`;
  writeFileSync(path.join(root, "doc.txt"), doc);
  const { stdout } = await call("shell", { command: "cat doc.txt" }, false);
  expect(String(stdout)).toContain(
    `${doc.slice(0, 6_000)}\n[… ${String(doc.length - 10_000)} chars omitted`,
  );
});

it("is not shown in what a search cuts at its limit", async () => {
  const [text, secret] = SECRETS["a value behind its name"]!;
  for (let before = 460; before <= 500; before += 8) {
    writeFileSync(
      path.join(root, "only.txt"),
      `${"m ".repeat(before / 2)}${text} and more of the line${" x".repeat(200)}\n`,
    );
    const result = await call("grep", { pattern: "MISTRAL", path: "only.txt" }, true, short);
    expect(String(result.matches)).toMatch(/truncated \d+ chars/);
    expect(shown(JSON.stringify(screenToolResultSecrets(result).value), secret)).toBe(false);
  }
});
