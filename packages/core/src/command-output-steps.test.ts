import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { scanSecretsAndPii } from "@omega/memory/guards";
import { describe, expect, it } from "vitest";
import { spillCommandOutput } from "./command-output-spill.js";
import { runAtOnce, runInSteps } from "./run-in-steps.js";
import {
  redactSecretSpans,
  redactSecretSpansKeepingLines,
  redactingKeepingLines,
  secretAround,
} from "./runtime-tool-result-screen.js";
import {
  extractSalientDiagnosticHunks,
  extractingSalientHunks,
} from "./salience-output-compressor.js";
import type { Sandbox } from "./types.js";

const base64 = (length: number, from = 0) =>
  Array.from(
    { length },
    (_, at) => "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zZ0"[(at * 7 + from) % 34],
  ).join("");
const JWT = `eyJ${base64(33)}.${base64(40, 3)}.${base64(43, 5)}`;
const KEY = `sk-ant-${base64(40)}`;
const PEM = [
  "-----BEGIN RSA " + "PRIVATE KEY-----",
  ...Array.from({ length: 24 }, (_, at) => base64(64, at)),
  "-----END RSA " + "PRIVATE KEY-----",
];
const row = (at: number) => `row ${at} of a table with some words`;

describe("a long command output", () => {
  it("is read in steps with the result of one go", async () => {
    const lines = Array.from({ length: 30_000 }, (_, at) => row(at));
    lines[7] = KEY;
    lines[1_999] = `"${JWT.slice(0, 2)}\r`;
    lines[2_000] = `  ${JWT.slice(2)}"`;
    lines.splice(9_990, 0, ...PEM);
    lines[25_000] = "fatal: the disk is full at main.c:12:3:";
    lines[29_999] = "-----BEGIN " + "PRIVATE KEY-----";
    const text = lines.join("\n");
    const masked = await runInSteps(redactingKeepingLines(text), 0);
    expect(masked).toBe(redactSecretSpansKeepingLines(text));
    for (const secret of [KEY, JWT.slice(2), ...PEM.slice(1, -1)])
      expect(masked).not.toContain(secret);
    expect(masked.split("\n")).toHaveLength(lines.length);
    const hunks = await runInSteps(extractingSalientHunks(text, 0, text.length), 0);
    expect(hunks).toEqual(extractSalientDiagnosticHunks(text, 0, text.length));
    expect(hunks.text).toContain("fatal: the disk is full");
  });

  it("is searched for every kind of secret, and for nothing else", () => {
    const secrets = [
      KEY,
      JWT,
      ...PEM,
      "password: Tr0ub4dor&3-horse",
      "https://user:hunter2hunter2@host.example/x",
    ];
    const text = [...secrets, "someone@host.example", "+491701234567", "4111 1111 1111 1111"].join(
      "\n",
    );
    const kinds = new Set(scanSecretsAndPii(text).map((finding) => finding.class));
    expect(kinds).toEqual(new Set(["secret", "pii"]));
    const masked = redactSecretSpansKeepingLines(text);
    expect(scanSecretsAndPii(masked).filter((finding) => finding.class === "secret")).toEqual([]);
    expect(masked.split("\n").slice(-3)).toEqual([
      "someone@host.example",
      "+491701234567",
      "4111 1111 1111 1111",
    ]);
  });

  it("lets a key press through while it is read", async () => {
    let turns = 0;
    const paused = function* () {
      for (let at = 0; at < 5; at += 1) yield;
      return "done";
    };
    const count = setInterval(() => {}, 1_000);
    const turn = () => {
      turns += 1;
      if (turns < 100) setImmediate(turn);
    };
    setImmediate(turn);
    expect(await runInSteps(paused(), 0)).toBe("done");
    clearInterval(count);
    expect(turns).toBeGreaterThanOrEqual(4);
    expect(runAtOnce(paused())).toBe("done");
  });

  it("is saved with its secrets masked", async () => {
    const files = new Map<string, string>();
    const sandbox = {
      writeFile: async (path: string, text: string) => void files.set(path, text),
      listFiles: async () => [".gitignore"],
    } as unknown as Sandbox;
    const output = [
      ...Array.from({ length: 2_000 }, (_, at) => row(at)),
      KEY,
      ...PEM,
      ...Array.from({ length: 2_000 }, (_, at) => row(at)),
    ].join("\n");
    const { savedTo } = await spillCommandOutput(sandbox, output, {
      tool: "shell",
      stream: "stdout",
      budget: 2_000,
      readToolName: "file_read",
      readLimitBytes: 1_000_000,
      redactSecrets: true,
      salienceCompression: true,
    });
    const saved = files.get(savedTo ?? "") ?? "";
    expect(saved.split("\n")).toHaveLength(output.split("\n").length);
    expect(saved).not.toContain(KEY);
    expect(saved).not.toContain(PEM[3]);
  });

  it("shows errors from the middle with their line numbers, as they stand in the masked copy", async () => {
    const sandbox = {
      writeFile: async () => {},
      listFiles: async () => [".gitignore"],
    } as unknown as Sandbox;
    const lines = Array.from({ length: 4_000 }, (_, at) => row(at));
    lines[1_500] = `fatal: no answer ${"x".repeat(230)} ${KEY}`;
    lines.splice(2_000, PEM.length + 1, "error: the server refused", ...PEM);
    lines[2_500] = `error: "${JWT.slice(0, 50)}`;
    lines[2_501] = `${JWT.slice(50)}"`;
    const show = async (text: string) =>
      (
        await spillCommandOutput(sandbox, text, {
          tool: "shell",
          stream: "stdout",
          budget: 8_000,
          readToolName: "file_read",
          readLimitBytes: 1_000_000,
          redactSecrets: true,
          salienceCompression: true,
        })
      ).text;
    const shown = await show(lines.join("\n"));
    expect(shown).toContain("L1501: fatal: no answer");
    expect(shown).toContain("L2001: error: the server refused");
    expect(shown).toContain("L2002: [REDACTED:secret.pem-private-key]");
    for (const part of [
      KEY.slice(0, 14),
      PEM[1]!.slice(0, 20),
      PEM[2]!.slice(0, 20),
      JWT.slice(4, 24),
      JWT.slice(50, 70),
    ])
      expect(shown).not.toContain(part);
    const plain = lines.map((line, at) => (line.startsWith("row") ? line : row(at)));
    plain[1_500] = "fatal: no answer";
    expect(await show(plain.join("\n"))).toContain(
      "L1499: row 1498 of a table with some words\nL1500: row 1499 of a table with some words\nL1501: fatal: no answer\n",
    );
  });

  it("shows no piece of a secret that a line end or a cut has parted, wherever it lies", async () => {
    const sandbox = {
      writeFile: async () => {},
      listFiles: async () => [".gitignore"],
    } as unknown as Sandbox;
    const show = async (text: string) =>
      redactSecretSpans(
        (
          await spillCommandOutput(sandbox, text, {
            tool: "shell",
            stream: "stdout",
            budget: 2_000,
            readToolName: "file_read",
            readLimitBytes: 1_000_000,
            redactSecrets: true,
            salienceCompression: true,
          })
        ).text,
      );
    const around = (...middle: string[]) =>
      [
        ...Array.from({ length: 300 }, (_, at) => row(at)),
        ...middle,
        ...Array.from({ length: 300 }, (_, at) => row(at)),
      ].join("\n");
    const parts = [...PEM.slice(1, -1), KEY.slice(7), JWT.slice(3, 40), JWT.slice(50)].map((part) =>
      part.slice(0, 12),
    );
    const texts = {
      "a private key behind an error": around("error: bad key", ...PEM),
      "a private key without its end": around("error: bad key", ...PEM.slice(0, 9)),
      "a key at the cut of a long line": around(
        ...Array.from({ length: 60 }, (_, at) => `error: ${"x".repeat(195 + at)} ${KEY}`),
      ),
      "a token over two lines": around(`error: "${JWT.slice(0, 50)}`, `${JWT.slice(50)}"`),
      "a token over old line ends": `${"wait\n".repeat(900)}"${JWT.slice(0, 50)}\r${JWT.slice(50)}"\n`,
      "a private key between lines that repeat": `${"wait\n".repeat(900)}${PEM.join("\r")}\n`,
    };
    for (const [name, text] of Object.entries(texts)) {
      const shown = await show(text);
      for (const part of parts) expect(shown, name).not.toContain(part);
    }
    expect(await show(around(`error: the key ${KEY} is not valid`))).toContain(
      "L301: error: the key [REDACTED:secret.anthropic-key] is not valid\nL302: row 0 of a table",
    );
  });

  it("cuts no sign-in header between its name and its value", () => {
    const line = `Authorization: Bearer ${base64(39)}`;
    const text = `${row(1)}\n${line}\n${row(2)}`;
    const [start, end] = [text.indexOf(line), text.indexOf(line) + line.length];
    for (let at = start + 1; at < end; at += 1)
      expect(secretAround(text, at), String(at)).toEqual({ start, end });
    expect(secretAround(text, start)).toBeUndefined();
  });

  // Before, a list of every word and one of every character took 2 GB for 32 MB; the process below ended for want of memory.
  it("needs little memory beside its text", { timeout: 120_000 }, async () => {
    const screen = fileURLToPath(new URL("../dist/runtime-tool-result-screen.js", import.meta.url));
    const script = `
      const { redactSecretSpansKeepingLines } = await import(${JSON.stringify(screen)});
      const rows = [];
      for (let at = 0; at < 300000; at += 1) rows.push("row " + at + " of a table, with a word or two and as many letters as a line");
      const text = Buffer.from(rows.join("\\n")).toString("utf8");
      rows.length = 0;
      process.stdout.write(String(redactSecretSpansKeepingLines(text) === text));
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--max-old-space-size=300", "--input-type=module", "-e", script],
      { env: {}, timeout: 110_000 },
    );
    expect(stdout).toBe("true");
  });
});
