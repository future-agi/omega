import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { screenToolResultSecrets, withoutKeysCutBySearch } from "./runtime-tool-result-screen.js";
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
    const places = [2_000, 3_333, LENGTH - 6_667];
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
      const HEAD = 3_333;
      const TAIL = 6_667;
      const start = HEAD - Math.floor(text.length / 2);
      const doc = `${fill(start, true)}${text}${fill(LENGTH - start - text.length, true)}`;
      writeFileSync(path.join(root, "doc.txt"), doc);
      const { stdout, evidence } = await call("shell", { command: "cat doc.txt" });
      const head = String(stdout).slice(
        String(stdout).indexOf("]\n") + 2,
        String(stdout).indexOf("\n[… "),
      );
      expect(doc.startsWith(head)).toBe(true);
      expect(head.length).toBeLessThanOrEqual(HEAD);
      expect(String(stdout)).toContain(`${String(LENGTH - head.length - TAIL)} chars omitted`);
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
  const doc = `${"ab, ".repeat(830)}${text}${", ab".repeat(6_670)}`;
  writeFileSync(path.join(root, "doc.txt"), doc);
  const { stdout } = await call("shell", { command: "cat doc.txt" }, false);
  expect(String(stdout)).toContain(
    `${doc.slice(0, 3_333)}\n[… ${String(doc.length - 10_000)} chars omitted`,
  );
});

it("is not shown in what a search cuts at its limit", async () => {
  const [text, secret] = SECRETS["a value behind its name"]!;
  for (let before = 460; before <= 500; before += 8) {
    writeFileSync(
      path.join(root, "only.txt"),
      `${"m ".repeat(before / 2)}${text} and more of the line${" x".repeat(200)}\n`,
    );
    // Exercise the tool's output cap, not ripgrep's earlier per-line preview.
    const result = await call("grep", { pattern: "MISTRAL", path: "only.txt", maxColumns: 2_000 }, true, short);
    expect(String(result.matches)).toMatch(/truncated \d+ chars/);
    expect(shown(JSON.stringify(screenToolResultSecrets(result).value), secret)).toBe(false);
  }
});

describe("a long line that ripgrep has cut itself", () => {
  const MARKS = [
    " [... omitted end of long line]",
    " [... 1 more match]",
    " [... 12 more matches]",
  ];
  const HEX = "8f3a91c07be24d56a1f09c3e7b5d28640e9f1a7c3b5d8264";
  const KEYS: Record<string, readonly [string, string]> = {
    npm: ["npm_", BODY.slice(0, 36)],
    GitHub: ["ghp_", BODY.slice(0, 36)],
    "GitHub, a fine one": ["github_pat_", `11${BODY.toUpperCase().slice(0, 20)}_${BODY}`],
    Google: ["AIza", BODY.slice(0, 35)],
    AWS: ["AKIA", "QZ7RT2WXK4MNB6VC"],
    Anthropic: [["sk", "ant", "api03-"].join("-"), `${BODY}-${BODY}`],
    DeepSeek: ["sk-", HEX.slice(0, 32)],
    Perplexity: ["pplx-", `${BODY}${BODY.slice(3, 11)}`],
    Replicate: ["r8_", BODY.slice(0, 37)],
    Groq: ["gsk_", `${BODY}${BODY.slice(5, 17)}`],
    xAI: ["xai-", `${BODY}${BODY}`],
    Airtable: ["pat", `${BODY.slice(0, 14)}.${HEX}`],
    SendGrid: ["SG.", `${BODY.slice(0, 22)}.${BODY}`],
    Telegram: ["7412589630:AA", BODY.slice(0, 33)],
    Databricks: ["dapi", HEX.slice(0, 32)],
    "a web token": ["eyJ", `hbGciOiJIUzI1NiJ9.eyJ${BODY}.${BODY}`],
    "a sign-in in an address": ["postgres://shop:", `${BODY.slice(0, 24)}@db.example.com/shop`],
  };

  it.each(Object.entries(KEYS))("shows no piece of a key of %s", (_name, [front, body]) => {
    for (const between of ['{"at":1,"key":"', "see ", "\\n", "1:"])
      for (let kept = 1; kept <= body.length; kept += 1) {
        const line = `web.min.js:1:${"ab, ".repeat(9)}${between}${front}${body.slice(0, kept)}`;
        const out = withoutKeysCutBySearch(`a.ts:3:x\n${line}${MARKS[kept % 3]!}\nb.ts:4:y`);
        const seen = JSON.stringify(screenToolResultSecrets({ matches: out }).value);
        expect(shown(seen, body), `${between} ${String(kept)}: ${seen}`).toBe(false);
        expect(out.startsWith("a.ts:3:x\nweb.min.js:1:ab, ")).toBe(true);
        expect(out.endsWith(`${MARKS[kept % 3]!}\nb.ts:4:y`)).toBe(true);
      }
  });

  it("changes no other line", () => {
    const [front, body] = KEYS.npm!;
    const lines = [
      `a.ts:1:const key = "${front}${body}";`,
      `a.ts:2:${front}${body}`,
      ...[
        "the path/to/some/pattern",
        "function patternOf(task-queue",
        "see https://shop.example:8080/list",
        "http://localhost:3000",
        "a desk-top and a ghost-writer",
        "import { report } from './re_export'",
      ].map((end) => `web.min.js:1:${end}${MARKS[0]!}`),
    ].join("\n");
    expect(withoutKeysCutBySearch(lines)).toBe(lines);
  });

  it("reads a line once, however long a search lets it be", () => {
    const [front, body] = KEYS.npm!;
    const slow = `${`${front}a1`.repeat(40_000)}!`;
    const began = performance.now();
    for (const line of [slow, `pat1.${"sk-a1".repeat(40_000)}!`, `${"://a:b1".repeat(30_000)} `])
      expect(withoutKeysCutBySearch(line + MARKS[0]!)).toBe(line + MARKS[0]!);
    // Ten seconds and more when each beginning is followed to the end of the line.
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(withoutKeysCutBySearch(`${slow} ${front}${body.slice(0, 20)}${MARKS[0]!}`)).toBe(
      `${slow} ${MARKS[0]!}`,
    );
  });

  it("is what the search tool gives back", async () => {
    // What ripgrep printed is given here: not every machine has it, and a login shell finds its own programs.
    const [front, body] = KEYS.npm!;
    const sandbox = new LocalSandbox(root);
    const ran: string[] = [];
    sandbox.run = async ({ args }) => {
      ran.push(...(args ?? []));
      return {
        exitCode: 0,
        stdout: `web.min.js:1:var a=1,t="${front}${body.slice(0, 30)}${MARKS[0]!}\n`,
        stderr: "",
        timedOut: false,
      };
    };
    const result = await usual.execute("grep", { pattern: "var", path: "." }, {
      runId: "run",
      traceId: "trace",
      agent,
      sessionId: "session",
      sandbox,
    } as unknown as ToolExecutionContext);
    expect(ran).toContain("--max-columns-preview");
    expect(result).toMatchObject({
      ok: true,
      content: { engine: "ripgrep", matches: `web.min.js:1:var a=1,t="${MARKS[0]!}\n` },
    });
  });
});
