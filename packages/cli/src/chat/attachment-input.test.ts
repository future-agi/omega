import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildChatAttachmentInput, CHAT_ATTACHMENT_MAX_COUNT } from "./attachment-input.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fixture(files: Record<string, string | Buffer>): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omega-chat-attachments-"));
  temporaryDirectories.push(directory);
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(path.join(directory, name), contents);
  }
  return directory;
}

describe("buildChatAttachmentInput", () => {
  it("keeps repeated attachments in order and converts text documents to text parts", async () => {
    const workspaceRoot = await fixture({
      "first.csv": "name,value\nalpha,1\n",
      "second.md": "# Notes\n",
    });

    const result = await buildChatAttachmentInput(
      [
        { kind: "file", path: "first.csv" },
        { kind: "file", path: "second.md" },
      ],
      { workspaceRoot },
    );

    expect(result.parts.map((part) => part.type)).toEqual(["text", "text"]);
    expect(result.parts.map((part) => (part.type === "text" ? part.text : ""))).toEqual([
      '<file name="first.csv" mimeType="text/csv">\nname,value\nalpha,1\n\n</file>',
      '<file name="second.md" mimeType="text/markdown">\n# Notes\n\n</file>',
    ]);
  });

  it("loads --image input as a real image content part", async () => {
    const workspaceRoot = await fixture({
      "pixel.png": Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    });

    const result = await buildChatAttachmentInput([{ kind: "image", path: "pixel.png" }], {
      workspaceRoot,
    });

    expect(result.parts).toHaveLength(1);
    expect(result.parts[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      imageDetail: "original",
    });
    expect((result.parts[0] as { data?: string }).data).toBeDefined();
  });

  it("names the file and byte limit instead of silently dropping an attachment", async () => {
    const workspaceRoot = await fixture({ "too-many.txt": "not used" });
    const refs = Array.from({ length: CHAT_ATTACHMENT_MAX_COUNT + 1 }, (_, index) => ({
      kind: "file" as const,
      path: `missing-${index}.txt`,
    }));

    await expect(buildChatAttachmentInput(refs, { workspaceRoot })).rejects.toThrow(
      `the limit is ${CHAT_ATTACHMENT_MAX_COUNT} files per turn`,
    );
  });

  it("refuses absolute files outside the workspace and protected files inside it", async () => {
    const workspaceRoot = await fixture({ "safe.txt": "ok", ".env": "secret" });
    const outsideRoot = await fixture({ "private.txt": "private" });
    await expect(
      buildChatAttachmentInput([{ kind: "file", path: path.join(workspaceRoot, "safe.txt") }], {
        workspaceRoot,
      }),
    ).resolves.toMatchObject({ parts: [{ type: "text" }] });
    await expect(
      buildChatAttachmentInput([{ kind: "file", path: path.join(outsideRoot, "private.txt") }], {
        workspaceRoot,
      }),
    ).rejects.toThrow(/outside the trusted workspace/u);
    await expect(
      buildChatAttachmentInput([{ kind: "file", path: path.join(workspaceRoot, ".env") }], {
        workspaceRoot,
      }),
    ).rejects.toThrow(/protected/u);
  });

  it("rejects multi-hop symlink chains and symlinked parent directories for --image and --attach", async () => {
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const workspaceRoot = await fixture({
      "target.png": pngBytes,
      "target.pdf": "%PDF-1.4 fixture",
    });
    await symlink(path.join(workspaceRoot, "target.png"), path.join(workspaceRoot, "c.png"));
    await symlink(path.join(workspaceRoot, "c.png"), path.join(workspaceRoot, "b.png"));
    await symlink(path.join(workspaceRoot, "b.png"), path.join(workspaceRoot, "a.png"));

    await symlink(path.join(workspaceRoot, "target.pdf"), path.join(workspaceRoot, "c.pdf"));
    await symlink(path.join(workspaceRoot, "c.pdf"), path.join(workspaceRoot, "b.pdf"));
    await symlink(path.join(workspaceRoot, "b.pdf"), path.join(workspaceRoot, "a.pdf"));

    const realDir = path.join(workspaceRoot, "real-dir");
    await mkdir(realDir, { recursive: true });
    await writeFile(path.join(realDir, "inside.png"), pngBytes);
    await writeFile(path.join(realDir, "inside.pdf"), "%PDF-1.4 nested");
    await symlink(realDir, path.join(workspaceRoot, "sym-dir"));

    await expect(
      buildChatAttachmentInput([{ kind: "image", path: "a.png" }], { workspaceRoot }),
    ).rejects.toThrow(/the path is not a regular file/u);
    await expect(
      buildChatAttachmentInput([{ kind: "file", path: "a.pdf" }], { workspaceRoot }),
    ).rejects.toThrow(/could not attach file "a.pdf": the path is not a regular file/u);
    await expect(
      buildChatAttachmentInput([{ kind: "image", path: "sym-dir/inside.png" }], { workspaceRoot }),
    ).rejects.toThrow(/not a regular file/u);
    await expect(
      buildChatAttachmentInput([{ kind: "file", path: "sym-dir/inside.pdf" }], { workspaceRoot }),
    ).rejects.toThrow(/not a regular file/u);

    // Regular in-workspace files still attach normally.
    await expect(
      buildChatAttachmentInput(
        [
          { kind: "image", path: "real-dir/inside.png" },
          { kind: "file", path: "real-dir/inside.pdf" },
        ],
        { workspaceRoot },
      ),
    ).resolves.toMatchObject({
      parts: [{ type: "image" }, { type: "file", filename: "inside.pdf" }],
    });
  });

  it("refuses a file whose media extension does not match its bytes", async () => {
    const workspaceRoot = await fixture({ "bad.pdf": "plain text" });
    await expect(
      buildChatAttachmentInput([{ kind: "file", path: "bad.pdf" }], { workspaceRoot }),
    ).rejects.toThrow(/extension does not match/u);
  });

  it("does not double-wrap --image refusal prefixes for outside-workspace or protected files", async () => {
    const workspaceRoot = await fixture({ ".env": "secret" });
    const outsideRoot = await fixture({ "foo.pdf": "%PDF-1.4" });
    const outsidePath = path.join(outsideRoot, "foo.pdf");
    const protectedPath = path.join(workspaceRoot, ".env");

    await expect(
      buildChatAttachmentInput([{ kind: "image", path: outsidePath }], { workspaceRoot }),
    ).rejects.toThrow(
      `could not attach image "${outsidePath}": the path is outside the trusted workspace or is protected`,
    );

    const protectedError = await buildChatAttachmentInput(
      [{ kind: "image", path: protectedPath }],
      { workspaceRoot },
    ).catch((err: unknown) => err);
    expect(protectedError).toBeInstanceOf(Error);
    const message = (protectedError as Error).message;
    expect(message).toBe(
      `could not attach image "${protectedPath}": the path is outside the trusted workspace or is protected`,
    );
    expect(message.match(/could not attach /gu)).toHaveLength(1);
  });
});
