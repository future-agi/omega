/** A picture, a PDF, a sound or a film named with `@` in a question on one line goes to a model that takes it, and never as text. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_IMAGE_INPUT_MAX_COUNT } from "./image-input.js";
import { resolveFileMentions } from "./input-workflow.js";
import { filesForModel } from "./mentioned-files.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const [TEXT, SIGHT] = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"];
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PDF = "%PDF-1.4 fixture";
const MP3 = "ID3 mp3 fixture!";
const MP4 = "\x00\x00\x00\x10ftypisom1234";

let root = "";
let home = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-picture-line-"));
  home = path.join(root, "work");
  mkdirSync(home);
  for (const name of ["shot.png", "two words.png", "Big.PNG", "../outside.png"])
    writeFileSync(path.join(home, name), Buffer.from(PIXEL, "base64"));
  for (const name of ["words.png", "notes.md"])
    writeFileSync(path.join(home, name), "the word is plum");
  for (const [name, bytes] of [
    ["report.pdf", PDF],
    ["talk.mp3", MP3],
    ["clip.mp4", MP4],
  ] as const)
    writeFileSync(path.join(home, name), bytes, "latin1");
  writeFileSync(path.join(home, "big.pdf"), Buffer.alloc(4_500_001, 32));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

describe("a chat without the full screen", () => {
  let sent: string[] = [];
  beforeEach(() => {
    const model = (id: string, input: string[]) => ({
      [id]: {
        id,
        tool_call: true,
        modalities: { input, output: ["text"] },
        limit: { context: 131_072, output: 8_192 },
        cost: { input: 0.3, output: 0.7 },
      },
    });
    const models = { ...model(TEXT!, ["text"]), ...model(SIGHT!, ["text", "image"]) };
    const api = { groq: { id: "groq", models } };
    writeFileSync(
      path.join(home, "models-dev.json"),
      JSON.stringify({ fetchedAt: Date.now(), api }),
    );
    sent = [];
    vi.stubGlobal("fetch", (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body !== "string") throw new Error("blocked in this test");
      sent.push(init.body);
      return Response.json({ error: { message: "stub" } }, { status: 400 });
    }) as typeof fetch);
  });
  const ask = async (model: string, args: string[], typed: string[] = [], backend = "groq") => {
    let out = "";
    let err = "";
    sent = [];
    const code = await chatCommand(
      ["--backend", backend, "--model", model, "--trust-directory", "trusted", ...args],
      {
        workspace: home,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          OMEGA_HOME: home,
          GROQ_API_KEY: "test-groq",
          ANTHROPIC_API_KEY: "test-anthropic",
          OMEGA_MODELS_DEV_REFRESH: "0",
          OMEGA_TELEMETRY: "0",
        },
        isTty: false,
        sleep: async () => {},
        stdout: { write: (text: string) => ((out += text), true) } as never,
        stderr: { write: (text: string) => ((err += text), true) } as never,
        stdin: (async function* () {
          for (const line of typed) yield `${line}\n`;
        })() as never,
      },
    );
    expect(sent.length).toBeGreaterThan(0);
    return { code, out, err };
  };
  const QUESTION = "what is in @shot.png";
  const ways: [string, string[], string[]][] = [
    ["a question on the command line", [QUESTION], []],
    ["-p", ["-p", QUESTION], []],
    ["--json", ["--json", QUESTION], []],
    ["standard input", [], [QUESTION]],
    ["the line chat", ["--no-tui"], [QUESTION, "/exit"]],
  ];

  it.each(ways)(
    "%s sends the picture, and not its bytes as text",
    async (_name, args, typed) => {
      const { out, err } = await ask(SIGHT!, args, typed);
      const line = `\n  ${QUESTION}\n  \u21b3 attached image shot.png (70 B)\n\nomega\n  `;
      if (args.includes("--json")) expect(out).not.toContain("attached");
      else expect(out).toContain(line);
      for (const body of sent) {
        expect(body).toContain(`data:image/png;base64,${PIXEL}`);
        expect(body).toContain(QUESTION);
        expect(body).not.toContain("Referenced files");
        expect(body).not.toContain("Not sent to you");
      }
      expect(err).not.toContain("shot.png");
    },
    60_000,
  );

  it.each(ways)(
    "%s goes on with the name for a model that takes no pictures",
    async (_name, args, typed) => {
      const { out, err } = await ask(TEXT!, args, typed);
      for (const body of sent) {
        expect(body).toContain(`${QUESTION}\\n\\nNot sent to you: shot.png. You know the name`);
        expect(body).not.toContain("Referenced files");
        expect(body).not.toContain("image_url");
      }
      const note = `omega: ${TEXT} cannot take pictures; it only sees the name shot.png.\n`;
      expect(err.split(note)).toHaveLength(2);
      expect(out).not.toContain("cannot take");
    },
    60_000,
  );

  it("says inside the answer what --model auto attached to the model it chose", async () => {
    const { out } = await ask("auto", [QUESTION]);
    for (const body of sent) expect(body).toContain(`data:image/png;base64,${PIXEL}`);
    expect(out).toMatch(/\nomega\n[^\n]+\n {2}\u21b3 attached image shot\.png \(70 B\)\n {2}/u);
  }, 60_000);

  it("sends a PDF as a file to a model that takes one", async () => {
    await ask("claude-opus-5-6", ["read @report.pdf"], [], "anthropic");
    for (const body of sent) {
      expect(body).toContain(Buffer.from(PDF).toString("base64"));
      expect(body).not.toContain(PDF);
    }
  }, 60_000);

  it.each([
    ["report.pdf", "cannot take PDF files", "Omega can read the text of a PDF with its own tool."],
    ["talk.mp3", "cannot take sound files", "Gemini on Vertex AI can (--backend vertex)."],
    ["clip.mp4", "cannot take film files", "it only sees the name clip.mp4."],
  ])(
    "asks about %s by its name where the model does not take it",
    async (name, what, instead) => {
      const { err } = await ask(SIGHT!, [`what is ${name}, @${name}?`]);
      for (const body of sent) {
        expect(body).toContain(`Not sent to you: ${name}.`);
        expect(body).not.toContain(PDF);
      }
      expect(err).toContain(`omega: ${SIGHT} ${what}`);
      expect(err).toContain(instead);
    },
    60_000,
  );
});

describe("the files of a message", () => {
  const read = (prompt: string) =>
    resolveFileMentions(prompt, new LocalSandbox(chatSandboxPolicy(home)), { files: true });
  const forModel = async (prompt: string, takes: readonly string[]) =>
    filesForModel((await read(prompt)).files ?? [], "one", (kind) => takes.includes(kind));

  it("are read beside the other files, with a name in quotes or in capitals", async () => {
    const prompt = 'compare @"two words.png", @Big.PNG and @notes.md, not a@shot.png.';
    const { input, notices, files } = await read(prompt);
    const part = { type: "image", mimeType: "image/png", data: PIXEL, imageDetail: "original" };
    expect(files).toEqual([
      { path: "two words.png", kind: "image", bytes: 70, part },
      { path: "Big.PNG", kind: "image", bytes: 70, part },
    ]);
    expect(input).toBe(
      `${prompt}\n\nReferenced files:\n<file path="notes.md">\nthe word is plum\n</file>`,
    );
    expect(notices).toEqual(["  \u21b3 included notes.md (16 B)"]);
  });

  it("go to a model as what they are", async () => {
    const b64 = (text: string) => Buffer.from(text, "latin1").toString("base64");
    const prompt = "read @report.pdf, @talk.mp3 and @clip.mp4";
    expect((await read(prompt)).input).toBe(prompt);
    expect(await forModel(prompt, ["file", "audio", "video"])).toEqual({
      parts: [
        { type: "file", mimeType: "application/pdf", data: b64(PDF), filename: "report.pdf" },
        { type: "audio", mimeType: "audio/mpeg", data: b64(MP3) },
        { type: "video", mimeType: "video/mp4", data: b64(MP4) },
      ],
      sent: ["attached report.pdf (16 B)", "attached talk.mp3 (16 B)", "attached clip.mp4 (16 B)"],
      notSent: [],
      forModel: "",
    });
  });

  it("are named with the reason when no model can have them", async () => {
    const found = await forModel("see @big.pdf and @words.png", ["file", "image"]);
    expect(found.parts).toEqual([]);
    expect(found.notSent).toEqual([
      "big.pdf was not sent: it is larger than 4.5 MB. one only sees its name.",
      'words.png was not sent: file bytes are not a supported PNG, JPEG, GIF, or WebP image: "words.png". one only sees its name.',
    ]);
    expect(found.forModel).toContain("Not sent to you: big.pdf, words.png. You know the name");
  });

  it("have an upper number and an upper size for one message", async () => {
    const names = Array.from({ length: CHAT_IMAGE_INPUT_MAX_COUNT + 1 }, (_, n) => `p${n}.png`);
    for (const name of names) writeFileSync(path.join(home, name), Buffer.from(PIXEL, "base64"));
    const many = await forModel(names.map((name) => `@${name}`).join(" "), ["image"]);
    expect(many.parts).toHaveLength(CHAT_IMAGE_INPUT_MAX_COUNT);
    expect(many.notSent[0]).toContain(`${names.at(-1)} was not sent: one message takes 16 files`);
    const largePdf = Buffer.alloc(4_400_000, 32);
    largePdf.write(PDF, 0, "latin1");
    for (const name of ["a.pdf", "b.pdf", "c.pdf"]) writeFileSync(path.join(home, name), largePdf);
    const large = await forModel("@a.pdf @b.pdf @c.pdf", ["file"]);
    expect(large.parts).toHaveLength(2);
    expect(large.notSent[0]).toContain(
      "c.pdf was not sent: the files of one message may have 12 MB",
    );
  });

  it("are reported when they are not there or may not be read, as any other file", async () => {
    for (const name of ["gone.png", "gone.pdf", "../outside.png"]) {
      const { input, notices, files } = await read(`what is in @${name}`);
      expect(input, name).toBe(`what is in @${name}`);
      expect(files, name).toBeUndefined();
      expect(notices, name).toHaveLength(1);
      expect(notices[0], name).toContain(`could not include ${name}: `);
    }
  });

  it("are found by ~/ where the full path is allowed, and only there", async () => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    const { files } = await read("what is in @~/work/shot.png");
    expect(files).toEqual([
      expect.objectContaining({ path: "~/work/shot.png", part: expect.anything() }),
    ]);
    const outside = await read("what is in @~/outside.png");
    expect(outside.files).toBeUndefined();
    const reason = (notice: string | undefined) => notice?.split(": ").slice(1).join(": ");
    const full = await read(`what is in @${path.join(root, "outside.png")}`);
    expect(reason(outside.notices[0])).toBe(reason(full.notices[0]));
    vi.unstubAllEnvs();
  });

  it("are given only to a caller that sends them", async () => {
    const sandbox = new LocalSandbox(chatSandboxPolicy(home));
    expect(await resolveFileMentions(QUESTION_OF_A_PICTURE, sandbox)).not.toHaveProperty("files");
  });

  it("rejects @file multi-hop symlink chains inside the workspace", async () => {
    symlinkSync(path.join(home, "shot.png"), path.join(home, "chain-c.png"));
    symlinkSync(path.join(home, "chain-c.png"), path.join(home, "chain-b.png"));
    symlinkSync(path.join(home, "chain-b.png"), path.join(home, "chain-a.png"));
    const result = await resolveFileMentions(
      "look at @chain-a.png",
      new LocalSandbox(chatSandboxPolicy(home)),
      { files: true },
    );
    expect(result.files).toBeUndefined();
    expect(result.notices[0]).toContain("not a regular file");
  });
});

const QUESTION_OF_A_PICTURE = "what is in @shot.png";
