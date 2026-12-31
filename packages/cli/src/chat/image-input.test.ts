import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VIEW_IMAGE_MAX_BYTES } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  detectAttachmentRefs,
  detectImageRefs,
  stripLocalImageRefs,
  detectLocalImageAttachmentRefs,
  hasImageRefs,
  loadAttachmentPart,
  loadImagePart,
  type ImagePart
} from "./image-input.js";

// A real 1x1 transparent PNG (decoded from the canonical base64 below) so loadImagePart reads true bytes.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const STATIC_GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const GIF_HEADER_AND_TABLE = [
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
  0x00, 0x00, 0x00, 0xff, 0xff, 0xff
];
const GIF_FRAME = [
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0x02, 0x01, 0x4c, 0x00
];

let tmpDir: string;
let pngPath: string;

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "omega-image-input-"));
  pngPath = join(tmpDir, "shot.png");
  await writeFile(pngPath, Buffer.from(PNG_B64, "base64"));
});

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe("detectImageRefs", () => {
  it("finds an @-mention, a rooted bare path, and an http url, stripping them from cleanedText", () => {
    const text = "look at @assets/logo.png and ./shots/diagram.jpeg plus https://cdn.example.com/pic.webp please";
    const { refs, cleanedText } = detectImageRefs(text);

    const fileMentions = refs.filter((r) => r.kind === "file").map((r) => r.value);
    const urls = refs.filter((r) => r.kind === "url").map((r) => r.value);

    expect(fileMentions).toContain("assets/logo.png");
    expect(fileMentions).toContain("./shots/diagram.jpeg");
    expect(urls).toContain("https://cdn.example.com/pic.webp");

    // The raw refs must be gone from the prompt text.
    expect(cleanedText).not.toContain("assets/logo.png");
    expect(cleanedText).not.toContain("diagram.jpeg");
    expect(cleanedText).not.toContain("cdn.example.com");
    // The surrounding prose survives.
    expect(cleanedText).toContain("look at");
    expect(cleanedText).toContain("please");
  });

  it("leaves non-image text untouched (no refs, identical cleanedText)", () => {
    const text = "what is the capital of France? see notes.txt and config.yaml.";
    const { refs, cleanedText } = detectImageRefs(text);
    expect(refs).toEqual([]);
    expect(cleanedText).toBe(text);
  });

  it("does not swallow trailing prose punctuation into the ref", () => {
    const { refs, cleanedText } = detectImageRefs("check ./img.png.");
    expect(refs).toHaveLength(1);
    expect(refs[0]?.value).toBe("./img.png");
    expect(cleanedText).toBe("check.");
  });

  it("leaves image file names mentioned in prose in the prompt (f0014)", () => {
    // Pre-fix, every bare *.png/*.jpg token was lifted out as an attachment: the model received
    // "optimize and", and the TUI printed a generic connection error per (missing) file.
    const text = "optimize public/logo.png and public/hero.jpg";
    expect(detectImageRefs(text)).toEqual({ refs: [], cleanedText: text });
    expect(detectImageRefs("rename logo.png to brand.png, then check img.png.")).toEqual({
      refs: [],
      cleanedText: "rename logo.png to brand.png, then check img.png."
    });
    // Explicit attachment syntax and rooted paths (drag-and-drop, paste) still attach.
    expect(detectImageRefs("see @shot.png and /tmp/drop.png and ~/Desktop/s.webp").refs.map((ref) => ref.value)).toEqual([
      "shot.png",
      "/tmp/drop.png",
      "~/Desktop/s.webp"
    ]);
  });

  it("strips a query string before checking the extension and does not double-count a url as a file", () => {
    const { refs } = detectImageRefs("see https://h.test/a.png?size=large now");
    expect(refs).toHaveLength(1);
    expect(refs[0]).toEqual({ kind: "url", value: "https://h.test/a.png?size=large" });
  });

  it("parses a JSON-quoted image mention without splitting spaces or escaped characters", () => {
    const path = '/tmp/My Images/say "hello" \\ 例.png';
    const mention = `@${JSON.stringify(path)}`;
    const { refs, cleanedText } = detectImageRefs(`look ${mention} please`);

    expect(refs).toEqual([{ kind: "file", value: path }]);
    expect(cleanedText).toBe("look please");
  });

  it("does not reinterpret a consumed quoted path tail as a second image", () => {
    const { refs, cleanedText } = detectImageRefs('look @"/tmp/My Image.png" now');

    expect(refs).toEqual([{ kind: "file", value: "/tmp/My Image.png" }]);
    expect(cleanedText).toBe("look now");
  });

  it("unquotes and unescapes paths pasted by terminal drag-and-drop", () => {
    const { refs, cleanedText } = detectImageRefs(
      `compare "/tmp/My Screenshot.png" '/tmp/Designer Mockup.webp' /tmp/Second\\ Screenshot.jpg`
    );

    expect(refs).toEqual([
      { kind: "file", value: "/tmp/My Screenshot.png" },
      { kind: "file", value: "/tmp/Designer Mockup.webp" },
      { kind: "file", value: "/tmp/Second Screenshot.jpg" }
    ]);
    expect(cleanedText).toBe("compare");
  });

  it("preserves Windows separators while unquoting a dropped path", () => {
    const { refs, cleanedText } = detectImageRefs('inspect "C:\\\\Screenshots\\\\My Shot.png" now');

    expect(refs).toEqual([{ kind: "file", value: "C:\\\\Screenshots\\\\My Shot.png" }]);
    expect(cleanedText).toBe("inspect now");
  });

  it("keeps finding a rooted path after an apostrophe in ordinary prose", () => {
    expect(detectImageRefs("here's /tmp/shot.png")).toEqual({
      refs: [{ kind: "file", value: "/tmp/shot.png" }],
      cleanedText: "here's"
    });
    expect(detectImageRefs("what's wrong in ./err.png?")).toEqual({
      refs: [{ kind: "file", value: "./err.png" }],
      cleanedText: "what's wrong in?"
    });
  });

  it("never takes a quoted sentence as a path, but still finds the rooted path inside it", () => {
    const { refs, cleanedText } = detectImageRefs('I said "look at /tmp/a.png" please');

    expect(refs).toEqual([{ kind: "file", value: "/tmp/a.png" }]);
    expect(cleanedText).toBe('I said "look at " please');
  });
});

describe("detectAttachmentRefs", () => {
  it("detects audio, video, and files alongside images", () => {
    const result = detectAttachmentRefs("review @recording.mp3, @clip.mp4 and @brief.pdf");
    expect(result.refs).toEqual([
      { kind: "file", value: "recording.mp3", modality: "audio" },
      { kind: "file", value: "clip.mp4", modality: "video" },
      { kind: "file", value: "brief.pdf", modality: "file" },
    ]);
    expect(result.cleanedText).toBe("review and");
  });

  it("leaves non-image links in the prompt for web_fetch and video_transcript", () => {
    for (const text of [
      "read https://example.com/docs/index.html",
      "summarize https://github.com/org/repo/blob/main/README.md please",
      "transcribe https://example.com/ep1.mp3",
    ]) {
      expect(detectAttachmentRefs(text)).toEqual({ refs: [], cleanedText: text });
    }
    expect(detectAttachmentRefs("see https://cdn.example.com/chart.png").refs).toEqual([
      { kind: "url", value: "https://cdn.example.com/chart.png" },
    ]);
  });

  it("keeps text and config file mentions for the file-mention reader", () => {
    for (const text of ["check @package.json", "read @notes.md and @schema.xml", "open @data.xlsx or @bundle.zip"]) {
      expect(detectAttachmentRefs(text)).toEqual({ refs: [], cleanedText: text });
    }
  });

  it("does not attach ordinary unrooted filenames in prose", () => {
    const text = "please summarize report.pdf and meeting.mp4";
    expect(detectAttachmentRefs(text)).toEqual({ refs: [], cleanedText: text });
  });
});

describe("detectAttachmentRefs with pasted paths", () => {
  it("attaches a dropped file of any supported type whose path is quoted or escaped", () => {
    expect(detectAttachmentRefs("read '/tmp/my notes/spec v2.pdf' please").refs).toEqual([{ kind: "file", value: "/tmp/my notes/spec v2.pdf", modality: "file" }]);
    expect(detectAttachmentRefs("play /tmp/voice\\ memo.mp3").refs).toEqual([{ kind: "file", value: "/tmp/voice memo.mp3", modality: "audio" }]);
    expect(detectAttachmentRefs("'/tmp/a.png is about /tmp/readme.txt'").refs).toEqual([{ kind: "file", value: "/tmp/a.png" }]);
  });
});

describe("image markdown and models without vision", () => {
  it("keeps the space before a markdown image when its URL is taken out", () => {
    const { refs, cleanedText } = detectImageRefs("see ![alt text](https://e.x/a.png) here");
    expect(refs).toEqual([{ kind: "url", value: "https://e.x/a.png" }]);
    expect(cleanedText).toBe("see ![alt text]() here");
  });

  it("strips only local image refs, so a model without vision still gets the URL", () => {
    expect(stripLocalImageRefs("see ![alt text](https://e.x/a.png) here")).toBe("see ![alt text](https://e.x/a.png) here");
    expect(stripLocalImageRefs("compare @shot.png with https://e.x/b.png, please")).toBe("compare with https://e.x/b.png, please");
  });
});

describe("hasImageRefs", () => {
  it("is true when an image ref is present and false otherwise", () => {
    expect(hasImageRefs("here is @pic.png")).toBe(true);
    expect(hasImageRefs("the logo.png in public/ is too big")).toBe(false);
    expect(hasImageRefs("just plain text, no images")).toBe(false);
    expect(hasImageRefs("a non-image file report.pdf")).toBe(false);
  });
});

describe("detectLocalImageAttachmentRefs", () => {
  it("accepts @ attachment syntax but ignores bare filenames and remote URLs", () => {
    expect(detectLocalImageAttachmentRefs(
      'compare logo.png with @./shots/new.webp and @"/tmp/My Image.png" plus https://cdn.test/a.png'
    ).map((ref) => ref.value).sort()).toEqual(["./shots/new.webp", "/tmp/My Image.png"]);
  });

  it("keeps ambiguous filenames as prose but detects rooted local image paths", () => {
    expect(detectLocalImageAttachmentRefs(
      "logo.png /tmp/private.png ./screenshots/failure.webp ../up.jpg ~/home.gif C:\\shots\\win.png \\\\server\\share\\unc.jpeg"
    ).map((ref) => ref.value)).toEqual([
      "/tmp/private.png",
      "./screenshots/failure.webp",
      "../up.jpg",
      "~/home.gif",
      "C:\\shots\\win.png",
      "\\\\server\\share\\unc.jpeg"
    ]);
  });
});

describe("loadImagePart", () => {
  it("yields a data: URL with the right mime for a real local file", async () => {
    const part: ImagePart = await loadImagePart({ kind: "file", value: pngPath });
    expect(part.type).toBe("image");
    expect(part.mimeType).toBe("image/png");
    expect(part.url).toBeUndefined();
    expect(typeof part.data).toBe("string");
    expect(part.imageDetail).toBe("original");
    // The provider reconstructs the data: URL from mimeType+data — verify that round-trips.
    const dataUrl = `data:${part.mimeType};base64,${part.data}`;
    expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(part.data).toBe(PNG_B64);
  });

  it("passes a url straight through without fetching or base64", async () => {
    const part = await loadImagePart({ kind: "url", value: "https://h.test/x.gif" });
    expect(part).toEqual({ type: "image", url: "https://h.test/x.gif", imageDetail: "original" });
    expect(part.data).toBeUndefined();
  });

  it("loads local audio and PDF parts with MIME and filename metadata", async () => {
    const audioPath = join(tmpDir, "recording.mp3");
    const pdfPath = join(tmpDir, "brief.pdf");
    await writeFile(audioPath, Buffer.from("ID3 audio bytes"));
    await writeFile(pdfPath, Buffer.from("%PDF-1.7 fixture"));

    await expect(loadAttachmentPart({ kind: "file", value: audioPath })).resolves.toMatchObject({
      type: "audio", mimeType: "audio/mpeg", data: Buffer.from("ID3 audio bytes").toString("base64")
    });
    await expect(loadAttachmentPart({ kind: "file", value: pdfPath })).resolves.toMatchObject({
      type: "file", mimeType: "application/pdf", filename: "brief.pdf", data: Buffer.from("%PDF-1.7 fixture").toString("base64")
    });
  });

  it("refuses a key under the name of a PDF", async () => {
    const disguised = join(tmpDir, "report.pdf");
    await writeFile(disguised, "not a document");
    await expect(loadAttachmentPart({ kind: "file", value: disguised })).rejects.toThrow("not what the name says");
  });

  it("rejects single-hop, multi-hop symlink chains, and symlinked parent directories before reading bytes", async () => {
    const targetPng = join(tmpDir, "target.png");
    await writeFile(targetPng, Buffer.from(PNG_B64, "base64"));
    const hopC = join(tmpDir, "c.png");
    const hopB = join(tmpDir, "b.png");
    const hopA = join(tmpDir, "a.png");
    await symlink(targetPng, hopC);
    await symlink(hopC, hopB);
    await symlink(hopB, hopA);
    await expect(loadImagePart({ kind: "file", value: hopC })).rejects.toThrow(/not a regular file/);
    await expect(loadImagePart({ kind: "file", value: hopA })).rejects.toThrow(/not a regular file/);

    const targetPdf = join(tmpDir, "target.pdf");
    await writeFile(targetPdf, Buffer.from("%PDF-1.7 fixture"));
    const pdfHop = join(tmpDir, "link.pdf");
    await symlink(targetPdf, pdfHop);
    await expect(loadAttachmentPart({ kind: "file", value: pdfHop })).rejects.toThrow(/not a regular file/);

    const realDir = join(tmpDir, "real-dir");
    const symDir = join(tmpDir, "sym-dir");
    await mkdir(realDir, { recursive: true });
    await writeFile(join(realDir, "nested.png"), Buffer.from(PNG_B64, "base64"));
    await symlink(realDir, symDir);
    await expect(
      loadImagePart({ kind: "file", value: join(symDir, "nested.png") }, { workspaceRoot: tmpDir }),
    ).rejects.toThrow(/not a regular file/);
    await expect(
      loadImagePart({ kind: "file", value: join(realDir, "nested.png") }, { workspaceRoot: tmpDir }),
    ).resolves.toMatchObject({ type: "image", mimeType: "image/png" });
  });

  it("accepts a valid static GIF through the shared byte validator", async () => {
    const gifPath = join(tmpDir, "still.gif");
    await writeFile(gifPath, Buffer.from(STATIC_GIF_B64, "base64"));

    const part = await loadImagePart({ kind: "file", value: gifPath });

    expect(part).toMatchObject({ type: "image", mimeType: "image/gif", imageDetail: "original" });
    expect(part.data).toBe(STATIC_GIF_B64);
  });

  it("rejects an animated GIF before it can reach a provider", async () => {
    const gifPath = join(tmpDir, "animated.gif");
    await writeFile(gifPath, Buffer.from([...GIF_HEADER_AND_TABLE, ...GIF_FRAME, ...GIF_FRAME, 0x3b]));

    await expect(loadImagePart({ kind: "file", value: gifPath })).rejects.toThrow(/animated or malformed GIF/i);
  });

  it("rejects an extension/signature mismatch", async () => {
    const mismatchedPath = join(tmpDir, "not-really-jpeg.jpg");
    await writeFile(mismatchedPath, Buffer.from(PNG_B64, "base64"));

    await expect(loadImagePart({ kind: "file", value: mismatchedPath })).rejects.toThrow(
      /extension\/signature mismatch/i
    );
  });

  it("rejects an oversized sparse file from metadata before reading its content", async () => {
    const sparsePath = join(tmpDir, "oversized.png");
    await writeFile(sparsePath, new Uint8Array());
    await truncate(sparsePath, VIEW_IMAGE_MAX_BYTES + 1);

    await expect(loadImagePart({ kind: "file", value: sparsePath })).rejects.toThrow(
      new RegExp(`${VIEW_IMAGE_MAX_BYTES}-byte attachment cap`)
    );
  });

  it("throws on a missing file (fail-closed)", async () => {
    await expect(loadImagePart({ kind: "file", value: join(tmpDir, "nope.png") })).rejects.toThrow(
      /could not read image file/
    );
  });

  it("throws on an unknown extension", async () => {
    await expect(loadImagePart({ kind: "file", value: "data.bin" })).rejects.toThrow(
      /unsupported attachment extension/
    );
  });
});
