// buildMediaParts and the run recovery for inbound channel media, without a mount: the shutdown signal, the run request's
// byte budget, the type the bytes show, and the empty part list a channel must never post.
import { describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "./channel-inbox.js";
import { MEDIA_MAX_BYTES, MEDIA_REFUSAL, MEDIA_RUN_BODY_BYTES, MediaRefusal, buildMediaParts, mediaLimits, type Downloaded, type MediaRef } from "./channel-media.js";
import { CHANNEL_RUN_BODY_BYTES } from "./channel-run-body.js";
import { recoverChannelRun } from "./channel-run-recovery.js";

const limits = mediaLimits(undefined);
const MIB = 1024 * 1024;
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const pdf = Buffer.from("%PDF-1.4 fixture");
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const html = Buffer.from("<!doctype html><title>x</title>");
const got = (bytes: Uint8Array, contentType?: string): Downloaded => ({ bytes, contentType });
const one = (ref: Partial<MediaRef>, bytes: Uint8Array, contentType?: string) =>
  buildMediaParts({ media: [{ id: "f", ...ref }], caption: "" }, limits, async () => got(bytes, contentType));

describe("buildMediaParts on shutdown", () => {
  it("rethrows a download error once the closing signal aborted, instead of the fixed refusal", async () => {
    const closing = new AbortController(), cut = new DOMException("closing", "AbortError");
    const download = async () => { closing.abort(); throw cut; };
    const built = buildMediaParts({ media: [{ id: "f", mimeType: "application/pdf" }], caption: "" }, limits, download, closing.signal);
    await expect(built).rejects.toBe(cut);
    await expect(built).rejects.not.toBeInstanceOf(MediaRefusal);
  });
  it("still gives the fixed refusal for a failed download while the mount is open", async () => {
    const closing = new AbortController();
    await expect(buildMediaParts({ media: [{ id: "f", mimeType: "application/pdf" }], caption: "" }, limits,
      async () => { throw new Error("502"); }, closing.signal)).rejects.toThrow(MEDIA_REFUSAL);
  });
});

describe("buildMediaParts within the run request's budget", () => {
  // The budget logic at a small budget (Studio's default 200,000 bytes), so the room arithmetic shows in small numbers.
  const small = { ...limits, runBodyBytes: 200_000 };
  it("gives each download the room left in the run request, not only the 10 MiB item limit", async () => {
    const caps: number[] = [];
    const download = vi.fn(async (_ref: MediaRef, maxBytes: number) => { caps.push(maxBytes); return got(Buffer.concat([pdf, Buffer.alloc(30_000, 32)])); });
    await buildMediaParts({ media: [{ id: "a", mimeType: "application/pdf" }, { id: "b", mimeType: "application/pdf" }], caption: "" }, small, download);
    expect(caps).toHaveLength(2);
    expect(caps[0]).toBeLessThan(150_000);
    expect(caps[1]).toBeLessThanOrEqual(caps[0]! - 25_000);
  });
  it("refuses the next item before downloading it when its declared size passes the room left", async () => {
    const download = vi.fn(async () => got(Buffer.concat([pdf, Buffer.alloc(100_000, 32)])));
    await expect(buildMediaParts({ media: [{ id: "a", mimeType: "application/pdf", size: 100_016 }, { id: "b", mimeType: "application/pdf", size: 100_016 }], caption: "" },
      small, download)).rejects.toThrow(MEDIA_REFUSAL);
    expect(download).toHaveBeenCalledTimes(1);
  });
  it("refuses a single item whose declared size passes the run request before any download", async () => {
    const download = vi.fn(async () => got(pdf));
    await expect(buildMediaParts({ media: [{ id: "a", mimeType: "application/pdf", size: 2 * MIB }], caption: "" }, small, download)).rejects.toThrow(MEDIA_REFUSAL);
    expect(download).not.toHaveBeenCalled();
  });
  it("is the channel run-body limit (16 MiB) in omega serve, and no media option raises it", () => {
    expect(MEDIA_RUN_BODY_BYTES).toBe(CHANNEL_RUN_BODY_BYTES);
    expect(limits.runBodyBytes).toBe(CHANNEL_RUN_BODY_BYTES);
    expect(mediaLimits({ runBodyBytes: 64 * MIB } as never).runBodyBytes).toBe(CHANNEL_RUN_BODY_BYTES);
  });
  it("reads one item at the 10 MiB item limit and its run request fits the channel run-body limit; a second is refused before download", async () => {
    const item = Buffer.concat([pdf, Buffer.alloc(MEDIA_MAX_BYTES - pdf.byteLength, 32)]);
    const parts = await buildMediaParts({ media: [{ id: "a", mimeType: "application/pdf", size: item.byteLength }], caption: "x".repeat(4_096) }, limits, async () => got(item));
    expect(Buffer.byteLength(JSON.stringify(parts)) + 4_096).toBeLessThanOrEqual(CHANNEL_RUN_BODY_BYTES);
    const download = vi.fn(async () => got(item));
    await expect(buildMediaParts({ media: [{ id: "a", mimeType: "application/pdf", size: item.byteLength }, { id: "b", mimeType: "application/pdf", size: item.byteLength }], caption: "" },
      limits, download)).rejects.toThrow(MEDIA_REFUSAL);
    expect(download).toHaveBeenCalledTimes(1);
  });
});

describe("buildMediaParts decides the type from the bytes", () => {
  it.each([
    ["a pdf declared image/png", { mimeType: "image/png" }, pdf, undefined],
    ["svg bytes declared image/png", { mimeType: "image/png" }, svg, "application/octet-stream"],
    ["html bytes declared application/pdf", { mimeType: "application/pdf" }, html, undefined],
    ["png bytes declared application/pdf", { mimeType: "application/pdf" }, png, undefined],
    ["png bytes the response calls image/svg+xml", { mimeType: "image/png" }, png, "image/svg+xml"],
    ["text/plain with a NUL byte", { mimeType: "text/plain" }, Buffer.from([0x61, 0x00, 0x62]), undefined],
    ["text/plain whose bytes are a png", { mimeType: "text/plain" }, png, undefined],
    ["application/json that does not parse", { mimeType: "application/json" }, Buffer.from("{nope"), undefined],
    ["an mp4 video (ISO brand isom) sent as audio/mp4", { mimeType: "audio/mp4" }, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom\0\0\0\0isommp41moov")]), undefined],
    ["a HEIC image sent as audio/ogg", { mimeType: "audio/ogg" }, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic\0\0\0\0mif1heicmeta")]), undefined],
    ["html behind two MPEG sync bytes sent as audio/mpeg", { mimeType: "audio/mpeg" }, Buffer.concat([Buffer.from([0xff, 0xfb]), Buffer.from("<html><script>alert(1)</script>")]), undefined],
    ["html behind two ADTS sync bytes sent as audio/aac", { mimeType: "audio/aac" }, Buffer.concat([Buffer.from([0xff, 0xf1]), Buffer.from("<html><script>alert(1)</script>")]), undefined]
  ])("refuses %s", async (_name, ref, bytes, contentType) => {
    await expect(one(ref, bytes, contentType)).rejects.toThrow(MEDIA_REFUSAL);
  });
  it("labels an image by its bytes: png bytes declared image/webp become image/png", async () => {
    expect(await one({ mimeType: "image/webp" }, png)).toEqual([{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
  });
  it("reads real audio headers: an M4A file, an MP3 frame and an ADTS frame", async () => {
    const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypM4A \0\0\0\0M4A mp42isom\0\0\0\0moov")]);
    expect(await one({ mimeType: "audio/mp4" }, m4a)).toEqual([{ type: "audio", data: m4a.toString("base64"), mimeType: "audio/mp4" }]);
    const android = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypmp42\0\0\0\0isomM4A mp42\0\0\0\0moov")]);
    expect(await one({ mimeType: "audio/mp4" }, android)).toEqual([{ type: "audio", data: android.toString("base64"), mimeType: "audio/mp4" }]);
    const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0]);
    expect(await one({ mimeType: "audio/mpeg" }, mp3)).toEqual([{ type: "audio", data: mp3.toString("base64"), mimeType: "audio/mpeg" }]);
    const adts = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0]);
    expect(await one({ mimeType: "audio/aac" }, adts)).toEqual([{ type: "audio", data: adts.toString("base64"), mimeType: "audio/aac" }]);
  });
  it("reads a JSON document saved with a UTF-8 byte order mark", async () => {
    const json = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]);
    expect(await one({ mimeType: "application/json" }, json)).toEqual([{ type: "file", data: json.toString("base64"), mimeType: "application/json" }]);
  });
  it("keeps a declared text type once the bytes prove to be text", async () => {
    const csv = Buffer.from("a,b\n1,2\n");
    expect(await one({ mimeType: "text/csv", filename: "t.csv" }, csv)).toEqual([{ type: "file", data: csv.toString("base64"), mimeType: "text/csv", filename: "t.csv" }]);
    const json = Buffer.from('{"a":1}');
    expect(await one({ mimeType: "application/json" }, json)).toEqual([{ type: "file", data: json.toString("base64"), mimeType: "application/json" }]);
  });
});

describe("recoverChannelRun", () => {
  it("never posts an empty part list: the admission is not marked attempted and no run starts", async () => {
    const inbox = new ChannelInbox();
    const item = inbox.admit({ channel: "telegram", installation: "i", eventId: "1", threadKey: "k", payload: {} });
    const runOnThread = vi.fn(async () => ({ id: "run-1", entryId: "greet", threadId: "thread-1" }));
    const client = { runOnThread, threadRuns: vi.fn(async () => ({ runs: [] })) } as never;
    await expect(recoverChannelRun(client, inbox, item, { threadId: "thread-1", entryId: "greet", input: [], idempotencyKey: "k" })).rejects.toThrow();
    expect(runOnThread).not.toHaveBeenCalled();
    expect(inbox.get(item)).toMatchObject({ state: "admitted", runAttempted: false });
  });
  it("posts a text input and a non-empty part list as before", async () => {
    const inbox = new ChannelInbox();
    for (const [eventId, input] of [["1", ""], ["2", [{ type: "text" as const, text: "hi" }]]] as const) {
      const item = inbox.admit({ channel: "gmail", installation: "i", eventId, threadKey: "k", payload: {} });
      const runOnThread = vi.fn(async () => ({ id: `run-${eventId}`, entryId: "greet", threadId: "thread-1" }));
      await recoverChannelRun({ runOnThread } as never, inbox, item, { threadId: "thread-1", entryId: "greet", input: input as never, idempotencyKey: eventId });
      expect(runOnThread).toHaveBeenCalledTimes(1);
    }
  });
});
