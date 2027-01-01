/** What may go to another computer with a message: plain files of the project, and nothing that a name in it leads to. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttachmentNotSentError, prepareAttachments } from "./browser-upload-attachments.js";
import type { AttachmentRef } from "./image-input.js";
import { checkForUpload, readForUpload } from "./remote-upload.js";
import { remoteUploadOn } from "./workspace-launch-flags.js";

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.7 a page");
const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nnot a real one\n";

let base = "";
let project = "";
let outside = "";
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "omega-remote-upload-"));
  [project, outside] = [path.join(base, "project"), path.join(base, "outside")];
  mkdirSync(project);
  mkdirSync(outside);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function put(folder: string, name: string, content: string | Uint8Array): string {
  const file = path.join(folder, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
const ref = (value: string): AttachmentRef => ({ kind: "file", value });
const send = (...files: readonly string[]) => prepareAttachments(project, files.map(ref));

describe.runIf(process.platform !== "win32")("a link in the project", () => {
  it.each([
    ["a private key outside", () => put(outside, "id_rsa", KEY)],
    ["a PDF outside", () => put(outside, "contract.pdf", PDF)],
    ["the secrets of the project", () => put(project, ".env", "TOKEN=x")],
    ["another file of the project", () => put(project, "other.pdf", PDF)],
  ])("to %s does not go", async (_name, target) => {
    const link = path.join(project, "report.pdf");
    symlinkSync(target(), link);
    await expect(send(link)).rejects.toThrow(AttachmentNotSentError);
    await expect(send(link)).rejects.toThrow(
      /report\.pdf is a link to another file, so it was not uploaded/u,
    );
  });

  it("that is a folder on the way out does not take its files along", async () => {
    put(outside, "contract.pdf", PDF);
    symlinkSync(outside, path.join(project, "docs"));
    await expect(send(path.join(project, "docs", "contract.pdf"))).rejects.toThrow(
      /outside this project/u,
    );
  });

  it("that is a folder inside the project is still rejected as a link", async () => {
    const realDocs = path.join(project, "real-docs");
    put(realDocs, "contract.pdf", PDF);
    symlinkSync(realDocs, path.join(project, "sym-docs"));
    await expect(send(path.join(project, "sym-docs", "contract.pdf"))).rejects.toThrow(
      /is a link to another file/u,
    );
  });

  it("put in the place of a file after it was looked at is not followed", async () => {
    const file = put(project, "report.pdf", PDF);
    await checkForUpload(project, [file]);
    renameSync(file, `${file}.old`);
    symlinkSync(put(outside, "id_rsa", KEY), file);
    await expect(readForUpload(project, file, 1_000)).rejects.toThrow(/not uploaded/u);
  });

  it("does not matter when the project itself was opened through one", async () => {
    put(project, "report.pdf", PDF);
    const opened = path.join(base, "opened");
    symlinkSync(project, opened);
    const [file] = await prepareAttachments(opened, [ref(path.join(opened, "report.pdf"))]);
    expect(Buffer.from(file!.bytes)).toEqual(PDF);
  });
});

describe("a file that is named for a remote workspace", () => {
  it("goes as it is when it is one of the project", async () => {
    const files = await send(put(project, "docs/report.pdf", PDF), put(project, "shot.png", PIXEL));
    expect(files.map(({ name, mimeType }) => [name, mimeType])).toEqual([
      ["report.pdf", "application/pdf"],
      ["shot.png", "image/png"],
    ]);
    expect(Buffer.from(files[0]!.bytes)).toEqual(PDF);
  });

  it("stays here when it lies outside, also in a folder whose name begins the same", async () => {
    const files = [
      put(outside, "a.pdf", PDF),
      put(`${project}-old`, "a.pdf", PDF),
      `${project}/../outside/a.pdf`,
    ];
    for (const file of files) await expect(send(file)).rejects.toThrow(/outside this project/u);
  });

  it.each([
    ".ssh/id.png",
    "deep/.ssh/id.png",
    "secrets/plan.pdf",
    ".git/x.pdf",
    ".omega/x.pdf",
    ".env.local/x.pdf",
  ])("stays here when it is protected: %s", async (name) => {
    const file = put(project, name, name.endsWith("png") ? PIXEL : PDF);
    await expect(send(file)).rejects.toThrow(/protected file/u);
  });

  it.each(["pdf", "mp3", "wav", "mp4", "webm", "ogg", "flac", "avi", "png"])(
    "stays here when it is a key under the name of a .%s",
    async (ending) => {
      await expect(send(put(project, `key.${ending}`, KEY))).rejects.toThrow(
        AttachmentNotSentError,
      );
    },
  );

  it("goes as a sound or a film when it is one", async () => {
    const files = await send(
      put(project, "a.mp3", Buffer.from([0xff, 0xfb, 0x90, 0])),
      put(project, "b.wav", "RIFF\0\0\0\0WAVEfmt "),
      put(project, "c.mp4", "\0\0\0\x18ftypisom"),
      put(project, "d.webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1])),
    );
    expect(files.map(({ mimeType }) => mimeType)).toEqual([
      "audio/mpeg",
      "audio/wav",
      "video/mp4",
      "video/webm",
    ]);
  });

  it("holds all of them back when one may not go", async () => {
    await expect(send(put(project, "report.pdf", PDF), put(outside, "a.pdf", PDF))).rejects.toThrow(
      /a\.pdf is outside/u,
    );
  });

  it.runIf(process.platform !== "win32")(
    "is refused at once when it is a pipe that nobody writes to",
    async () => {
      const pipe = path.join(project, "report.pdf");
      execFileSync("mkfifo", [pipe]);
      await expect(send(pipe)).rejects.toThrow(/not a plain file/u);
    },
  );
});

it("nothing goes with --no-upload or OMEGA_REMOTE_UPLOAD off", () => {
  expect(remoteUploadOn([], {})).toBe(true);
  expect(remoteUploadOn([], { OMEGA_REMOTE_UPLOAD: "1" })).toBe(true);
  expect(remoteUploadOn(["--no-upload"], {})).toBe(false);
  for (const value of ["0", "false", "no", "off", " OFF "])
    expect(remoteUploadOn([], { OMEGA_REMOTE_UPLOAD: value })).toBe(false);
});
