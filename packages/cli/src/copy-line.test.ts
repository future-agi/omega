/** What copy-line.ts lets into a command that Omega shows, and that the shells of this system read it back as it was. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { relaunchCommand } from "./chat/chat-relaunch.js";
import { refusedModelAdvice } from "./chat/refused-model-advice.js";
import { mcpSignInCommand } from "./chat/mcp-auth-state.js";
import { classifyMcpFailure } from "./chat/mcp-failure-hints.js";
import { mcpTrustHint } from "./chat/mcp-surface.js";
import {
  argumentToCopy,
  jsonToCopy,
  quotedToCopy,
  variableToCopy,
  wordToCopy,
} from "./copy-line.js";
import { workflowApprovalCommand, workflowResumeCommand } from "./workflow-approval-display.js";

const PLAIN = [
  "qwen2.5:3b",
  "hf.co/org/Model-GGUF:Q4_K_M",
  "arn:aws:bedrock:us-east-1:1:inference-profile/a.b-v1:0",
  "https://llm.example.net:8443/v1",
  "my_server-2",
  "a+b=c@d",
];
/** Each would be another command, a variable, an option or a pattern in at least one shell. */
const READ_DIFFERENTLY = [
  "x;y",
  "x&y",
  "x|y",
  "x y",
  "x>y",
  "x<y",
  "$(x)",
  "`x`",
  "$x",
  "%PATH%",
  "!x",
  "^x",
  "x'y",
  'x"y',
  "x\\y",
  "x*",
  "x?",
  "~x",
  "#x",
  "x,y",
  "(x)",
  "{x,y}",
  "[x]",
  "-x",
  "--x",
  "@",
  "@x;y",
  "=x",
  "x\ny",
  "x\u00a0y",
  "x\u201dy",
  "x\u115fy",
  "x\u0430",
  "x".repeat(257),
  "",
];

describe("wordToCopy", () => {
  it.each(PLAIN)("leaves %s as it is", (value) => expect(wordToCopy(value, "NAME")).toBe(value));
  it.each(READ_DIFFERENTLY)("puts the word in capitals for %j", (value) =>
    expect(wordToCopy(value, "NAME")).toBe("NAME"),
  );
  it.each(["@cf/meta/llama-3.1-8b-instruct", "@scope/server"])(
    "puts %s in double quotes",
    (value) => expect(wordToCopy(value, "NAME")).toBe(`"${value}"`),
  );
});

it("variableToCopy leaves only the name of a variable as it is", () => {
  expect(variableToCopy("LINEAR_API_KEY")).toBe("LINEAR_API_KEY");
  for (const name of ["PATH=./bin:/usr/bin", "A B", "1A", "-n", "A-B", "A.B", "", "$A"])
    expect(variableToCopy(name)).toBe("NAME");
});

describe("quotedToCopy", () => {
  it.each(PLAIN)("leaves %s as it is", (value) => expect(quotedToCopy(value)).toBe(value));
  it.each(["-y", "--reject", "--full access", "-"])(
    "has none for %s, which argumentToCopy keeps",
    (value) => {
      expect(quotedToCopy(value)).toBeUndefined();
      expect(argumentToCopy(value)).toBe(value.includes(" ") ? `"${value}"` : value);
    },
  );
  it("has none on Windows for a round bracket at the end of a word without a space", () => {
    for (const value of ["C:\\x)else;mkdir;HIT", "C:\\a(1)"]) {
      expect(quotedToCopy(value, "win32")).toBeUndefined();
      expect(quotedToCopy(value, "linux")).toBe(`"${value}"`);
    }
    expect(quotedToCopy("C:\\Program Files (x86)\\x", "win32")).toBe(
      '"C:\\Program Files (x86)\\x"',
    );
  });
  it.each([
    "/home/me/My Project",
    "C:\\Users\\me\\J\u00fcrgen B\\(new) a, b",
    "/data/\u6771\u4eac/it's #1; [x] {y} ~z",
  ])("puts %s in double quotes", (value) => expect(quotedToCopy(value)).toBe(`"${value}"`));
  it.each(["a&b", "a & b", "a|b", "a$(x) b", "a`x` b", 'a"b', "a %PATH% b", "a!b c", "a^b c"])(
    "puts %s in single quotes, and has none for it on Windows",
    (value) => {
      expect(quotedToCopy(value, "linux")).toBe(`'${value}'`);
      expect(quotedToCopy(value, "darwin")).toBe(`'${value}'`);
      expect(quotedToCopy(value, "win32")).toBeUndefined();
    },
  );
  it.each(["a\u01c0b", "a\u01c3b", "a\u02bab", "e\u0302 b"])(
    "does not put %j in double quotes",
    (value) => {
      expect(quotedToCopy(value, "linux")).toBe(`'${value}'`);
      expect(quotedToCopy(value, "win32")).toBeUndefined();
    },
  );
  it("keeps two backslashes in a row only on Windows, where a share begins with them", () => {
    expect(quotedToCopy("\\\\server\\my share", "win32")).toBe('"\\\\server\\my share"');
    for (const value of ["\\\\server\\my share", "a\\\\b", "a$\\\\b"])
      expect(quotedToCopy(value, "linux")).toBeUndefined();
  });
  it("has none on Windows for a folder that begins with ~", () => {
    for (const value of ["~", "~\\my dir", "~/my dir"]) {
      expect(quotedToCopy(value, "win32")).toBeUndefined();
      expect(quotedToCopy(value, "linux")).toBe(`"${value}"`);
    }
    expect(quotedToCopy("C:\\JANEDO~1\\x", "win32")).toBe('"C:\\JANEDO~1\\x"');
  });
  it.each([
    "a\u115f b",
    "a\ufe0f b",
    "a\u{e0100}$b",
    "a\u3164",
    "a ".repeat(2049),
    "it's $x",
    "a\nb",
    "a\u001bb",
    "it\u2019s $x",
    "a\u201b$x",
    "a\u202eb",
    "a dir\\",
  ])("has none for %j", (value) => {
    for (const platform of ["linux", "win32"] as const)
      expect(quotedToCopy(value, platform)).toBeUndefined();
  });
});

/** Texts with characters that end quotes, or that a shell reads as something else. */
const ODD_TEXTS = [
  "it's",
  "x) else mkdir y (",
  "<abc>",
  "a > b",
  "<b> a",
  'say "x"',
  "a&b|c",
  "$x",
  "`x`",
  "%x%",
  "a\\b",
  "a\\",
  "a\nb",
  '\\"; x',
  "\u2019; x",
  "\u01c0 x",
  "\u{1f600}!",
  "a\u115fb",
  "a\u{e0100}b",
  '<a>"<b>',
];

it("jsonToCopy keeps ordinary JSON, and writes what a shell could read differently as JSON does", () => {
  const json = JSON.stringify({ message: "Hello! Are you there?", tags: ["a-b", 1] });
  expect(jsonToCopy(json)).toBe(`'${json}'`);
  expect(jsonToCopy('{"ok":"<answer>"}')).toBe(`'{"ok":"<answer>"}'`);
  expect(jsonToCopy(JSON.stringify({ q: "What's new?" }))).toBe('\'{"q":"What\\u0027s new?"}\'');
  for (const text of ODD_TEXTS) {
    const shown = jsonToCopy(JSON.stringify({ message: text }));
    expect(shown, text).toMatch(/^'[^'&|<>()^%$`\u2018-\u201b\u01c0\p{DI}]*'$/u);
    expect(JSON.parse(shown.slice(1, -1)), text).toEqual({ message: text });
  }
});

describe("a shell reads back what was shown", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-copy-line-"));
    writeFileSync(
      path.join(dir, "say.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    // As npm installs a program on Windows: a cmd file, whose line is read once more.
    writeFileSync(
      path.join(dir, "say.cmd"),
      `@"${process.execPath}" "${path.join(dir, "say.mjs")}" %*\r\n`,
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const words = [
    "/home/me/My Project",
    "C:\\a dir\\(new) a, b;c's #1 [x] {y} ~z",
    "C:\\a;b,c's=[1]{2}#3~4",
    ...PLAIN,
  ];
  const read = (out: string): string[] => JSON.parse(out.trim()) as string[];
  const line = (all: readonly string[]) => all.map((word) => argumentToCopy(word)!).join(" ");
  const shown = line(words);

  it.runIf(process.platform !== "win32")("sh", () => {
    const all = [...words, "a$(x) b", "a`x`&b|c", 'a "b" %PATH% !c ^d', "-y"];
    const command = `"${process.execPath}" "${path.join(dir, "say.mjs")}" ${line(all)}`;
    expect(read(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }))).toEqual(all);
    const json = `"${process.execPath}" "${path.join(dir, "say.mjs")}" ${ODD_TEXTS.map((text) => jsonToCopy(JSON.stringify({ text }))).join(" ")}`;
    const back = read(execFileSync("/bin/sh", ["-c", json], { encoding: "utf8" }));
    expect(back.map((word) => JSON.parse(word) as unknown)).toEqual(
      ODD_TEXTS.map((text) => ({ text })),
    );
  });
  it.runIf(process.platform === "win32")("cmd, and PowerShell, through a cmd file", () => {
    const cmd = { cwd: dir, encoding: "utf8", windowsVerbatimArguments: true } as const;
    expect(read(execFileSync("cmd.exe", ["/d", "/s", "/c", `"say.cmd ${shown}"`], cmd))).toEqual(
      words,
    );
    const command = `& '${path.join(dir, "say.cmd")}' ${shown}`;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", command], {
      encoding: "utf8",
    });
    expect(read(out)).toEqual(words);
  });
});

describe("what Omega shows for a name that a shell would read differently", () => {
  const odd = "x;y";

  it("the command of a chat that moved keeps its options, and quotes only what needs it", () => {
    const args = [
      "--backend",
      "echo",
      "--workspace",
      "/data/my project",
      "--verify=off",
      "--session",
      "s-1",
    ];
    expect(relaunchCommand(args)).toBe(
      'omega chat --backend echo --workspace "/data/my project" --verify=off --session s-1',
    );
  });

  it("a model that Ollama does not have", () => {
    const error = { message: "model 'x' not found", type: "not_found_error" };
    const refused = `Model provider ollama failed: 404 ${JSON.stringify({ error })}`;
    const advice = (model: string) =>
      refusedModelAdvice(refused, { model, provider: "ollama", env: {} })?.again;
    expect(advice("qwen2.5:3b")).toContain("`ollama pull qwen2.5:3b`");
    expect(advice(odd)).toContain("`ollama pull MODEL`");
  });

  it("an MCP server", () => {
    expect(mcpSignInCommand("files")).toBe("omega mcp login files");
    expect(mcpSignInCommand(odd)).toBe("omega mcp login NAME");
    expect(mcpTrustHint(odd)).toContain("omega mcp trust NAME in a shell");
  });

  it("the variable with the key of an MCP server", () => {
    const line = (authTokenEnv: string, key?: string) => {
      const server = {
        name: "docs",
        url: "https://docs.example/mcp",
        placeholderEnvKeys: [],
        authTokenEnv,
      };
      const env = key === undefined ? {} : { [authTokenEnv]: key };
      return classifyMcpFailure(
        server,
        "MCP HTTP request failed with status 401.",
        env,
        undefined,
        undefined,
        "line",
      ).headline;
    };
    for (const key of [undefined, "k"]) {
      expect(line("DOCS_KEY", key)).toContain("export DOCS_KEY=…");
      expect(line("PATH=./bin:/usr/bin", key)).toContain("export NAME=…");
    }
  });

  it("an approval or a question of a workflow", () => {
    expect(workflowApprovalCommand("run-1", "review", "/data/my runs/a.json")).toBe(
      'omega workflow approve run-1 --approval review --run-store "/data/my runs/a.json"',
    );
    expect(workflowResumeCommand("run-1", "ask", undefined, ["it's"])).toBe(
      `omega workflow resume run-1 --resume-key ask --value-json '{"it\\u0027s":"<answer>"}'`,
    );
    for (const shown of [
      workflowApprovalCommand("run-1", "it's $(b)"),
      workflowResumeCommand("run-1", "it's `b`"),
      workflowApprovalCommand("--reject", "review"),
      workflowResumeCommand("run-1", "--value"),
    ])
      expect(shown).toContain("omega workflow approvals --json");
  });
});
