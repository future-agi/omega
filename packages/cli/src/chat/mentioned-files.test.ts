/** The files that a message of the full screen names: each one is read or says why not, and none stops the others. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { VIEW_IMAGE_MAX_BYTES } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  attachmentIsThere,
  CHAT_IMAGE_INPUT_MAX_COUNT,
  CHAT_IMAGE_INPUT_MAX_RAW_BYTES,
  detectAttachmentRefs,
} from "./image-input.js";
import { attachedFiles as filesOf, localFilesOf } from "./mentioned-files.js";

/** For a model that takes every kind, unless a test says something else. */
const attachedFiles = (
  refs: Parameters<typeof filesOf>[0],
  options: Partial<Parameters<typeof filesOf>[1]> = {},
) => filesOf(refs, { takes: () => true, ...options });

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
let root = "";
let shot = "";
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-attached-files-"));
  shot = path.join(root, "shot.png");
  await writeFile(shot, PIXEL);
});
afterAll(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }));

const file = (value: string) => ({ kind: "file", value }) as const;
const web = (value: string) => ({ kind: "url", value }) as const;
const said = (files: Awaited<ReturnType<typeof attachedFiles>>) =>
  files.map(({ part, notSent }) => notSent ?? part?.type);

describe("attachedFiles", () => {
  it("reads the files in the order of the message, and keeps the bytes of the local ones", async () => {
    const files = await attachedFiles([web("https://h.test/remote.png"), file(shot)]);
    expect(files.map(({ path: name }) => name)).toEqual(["https://h.test/remote.png", shot]);
    expect(said(files)).toEqual(["image", "image"]);
    expect(localFilesOf(files)).toEqual([
      { name: "shot.png", mimeType: "image/png", bytes: PIXEL },
    ]);
  });

  it("sends as many files as one message takes, web pictures too", async () => {
    const many = Array.from({ length: CHAT_IMAGE_INPUT_MAX_COUNT + 1 }, (_, n) =>
      web(`https://h.test/${n}.png`),
    );
    expect(said(await attachedFiles(many)).slice(-2)).toEqual([
      "image",
      `one message takes ${CHAT_IMAGE_INPUT_MAX_COUNT} files at most`,
    ]);
  });

  it("does not read a file that is too large, alone or with the others", async () => {
    const [large, almost] = ["large.pdf", "almost.pdf"].map((name) => path.join(root, name));
    await writeFile(large!, "%PDF-1.4");
    await truncate(large!, VIEW_IMAGE_MAX_BYTES + 1);
    await writeFile(almost!, "%PDF-1.4");
    await truncate(almost!, VIEW_IMAGE_MAX_BYTES);
    const fit = Math.floor(CHAT_IMAGE_INPUT_MAX_RAW_BYTES / VIEW_IMAGE_MAX_BYTES);
    const pdf = (value: string) => ({ ...file(value), modality: "file" }) as const;
    const files = await attachedFiles([
      pdf(large!),
      ...Array.from({ length: fit + 1 }, () => pdf(almost!)),
      file(shot),
    ]);
    expect(said(files)).toEqual([
      "it is larger than 4.5 MB",
      ...Array.from({ length: fit }, () => "file"),
      "the files of one message may have 12 MB together",
      "image",
    ]);
  });

  it("says why a file cannot be sent, without its path, and goes on", async () => {
    const [text, gone] = ["text.png", "gone.png"].map((name) => path.join(root, name));
    await writeFile(text!, "this is text");
    const files = await attachedFiles([file(text!), file(gone!), file(root), file(shot)]);
    expect(said(files)).toEqual([
      expect.stringContaining("file bytes are not a supported PNG, JPEG, GIF, or WebP image"),
      "no such file or directory",
      expect.stringContaining("unsupported attachment extension"),
      "image",
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "does not wait for a named pipe",
    async () => {
      const pipe = path.join(root, "pipe.png");
      execFileSync("mkfifo", [pipe]);
      const files = await attachedFiles([file(pipe), file(shot)]);
      expect(said(files)).toEqual([expect.stringContaining("not a regular file"), "image"]);
    },
    5_000,
  );

  it("does not look at a kind of file that the model does not take", async () => {
    const gone = path.join(root, "gone.png");
    const files = await attachedFiles([file(gone), file(shot)], { takes: () => false });
    expect(said(files)).toEqual(Array(2).fill("the model does not take such a file"));
    expect(files.map(({ path: name, bytes }) => [name, bytes])).toEqual([
      [gone, 0],
      [shot, 0],
    ]);
  });

  it("ends with the reason of a turn that was cancelled", async () => {
    const abort = new AbortController();
    const reason = new Error("cancelled");
    abort.abort(reason);
    await expect(attachedFiles([file(shot)], { signal: abort.signal })).rejects.toBe(reason);
  });

  it("rejects multi-hop symlink chains and symlinked parent directories without reading bytes", async () => {
    const c = path.join(root, "chain-c.png");
    const b = path.join(root, "chain-b.png");
    const a = path.join(root, "chain-a.png");
    await symlink(shot, c);
    await symlink(c, b);
    await symlink(b, a);

    const realDir = path.join(root, "real-sub");
    const symDir = path.join(root, "sym-sub");
    await mkdir(realDir, { recursive: true });
    await writeFile(path.join(realDir, "in.png"), PIXEL);
    await symlink(realDir, symDir);

    const files = await attachedFiles(
      [file(a), file(path.join(symDir, "in.png")), file(path.join(realDir, "in.png"))],
      { workspaceRoot: root },
    );
    expect(said(files)).toEqual([
      expect.stringContaining("not a regular file"),
      expect.stringContaining("not a regular file"),
      "image",
    ]);
  });
});

describe("the home folder", () => {
  afterEach(() => void vi.unstubAllEnvs());

  it("is what ~/ stands for at the start of a file's name", async () => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    await writeFile(path.join(root, "two words.png"), PIXEL);
    for (const [text, name] of [
      ["look at ~/shot.png", "~/shot.png"],
      ["look at @~/shot.png", "~/shot.png"],
      ['look at @"~/two words.png"', "~/two words.png"],
      ["look at ~\\shot.png", "~\\shot.png"],
    ] as const) {
      const { refs, cleanedText } = detectAttachmentRefs(text, attachmentIsThere);
      expect(refs, text).toEqual([file(name)]);
      expect(cleanedText).toBe("look at");
      expect(said(await attachedFiles(refs)), text).toEqual(["image"]);
    }
    for (const text of ["save it as ~/out.png", "save it as @~/out.png", "see @~root/shot.png"])
      expect(detectAttachmentRefs(text, attachmentIsThere).refs, text).toEqual([]);
  });
});

describe("the name of a file that is not there", () => {
  it("is ordinary text, with and without @", () => {
    const out = path.join(root, "out.png");
    for (const text of [
      `save it as @${out}`,
      `save it as ${out}`,
      `save it as @"${root}/my chart.png"`,
    ])
      expect(detectAttachmentRefs(text, attachmentIsThere), text).toEqual({
        refs: [],
        cleanedText: text,
      });
    expect(detectAttachmentRefs(`make ${shot} like @${out}`, attachmentIsThere)).toEqual({
      refs: [file(shot)],
      cleanedText: `make like @${out}`,
    });
    expect(attachmentIsThere(web("https://h.test/a.png"))).toBe(true);
  });
});
