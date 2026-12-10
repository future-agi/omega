import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runOutputFileBytes, runOutputFileListing, runOutputFiles } from "./run-output-files.js";

const MiB = 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]);
const PDF = Buffer.from("%PDF-1.7 report");
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const image = (filename: string, bytes: Uint8Array = PNG, mimeType = "image/png") => ({ type: "image", data: b64(bytes), mimeType, filename });
const file = (filename: string, bytes: Uint8Array = PDF, mimeType = "application/pdf") => ({ type: "file", data: b64(bytes), mimeType, filename });
const small = (n: number) => file(`f${n}.pdf`);

describe("runOutputFileListing", () => {
  it("lists image, audio, video and file parts in output order; text and event parts do not count", () => {
    const output = [{ type: "text", text: "hi" }, image("a.png"), { type: "event", name: "x" }, file("b.pdf"), { type: "text", text: "bye" }];
    const files = runOutputFiles(output);
    expect(files.map(f => [f.index, f.name, f.mediaType, f.size, f.source])).toEqual([[0, "a.png", "image/png", PNG.length, "inline"], [1, "b.pdf", "application/pdf", PDF.length, "inline"]]);
    expect(files[0]).toEqual({ index: 0, name: "a.png", mediaType: "image/png", size: PNG.length, sha256: sha(PNG), source: "inline" });
  });

  it("keeps later indexes stable when an earlier part is dropped or has no data", () => {
    const output = [{ type: "image", url: "http://example.test/a.png" }, { type: "file", filename: "empty.bin" }, image("c.png")];
    const listing = runOutputFileListing(output);
    expect(listing.files.map(f => f.index)).toEqual([2]);
    expect(listing.droppedUrls).toBe(1);
  });

  it("counts a dropped url only from the part's own url: an inherited Object.prototype.url adds none", () => {
    const output = [{ type: "file", filename: "empty.bin" }, { type: "image", data: "" }, image("c.png")];
    Object.defineProperty(Object.prototype, "url", { value: "http://example.test/inherited.png", configurable: true, writable: true });
    try {
      const listing = runOutputFileListing(output);
      expect(listing.droppedUrls).toBe(0);
      expect(listing.files.map(f => [f.index, f.source])).toEqual([[2, "inline"]]);
    } finally {
      delete (Object.prototype as { url?: unknown }).url;
    }
    expect(runOutputFileListing([{ type: "file", url: "http://example.test/own.png" }]).droppedUrls).toBe(1);
  });

  it("is deterministic: the same input gives a deep-equal listing", () => {
    const output = [image("a.png"), { type: "image", url: "https://example.test/x/y.png" }, file("b.pdf")];
    expect(runOutputFileListing(output)).toEqual(runOutputFileListing(output));
  });

  it("lists only https urls, with the rest counted in droppedUrls", () => {
    const listing = runOutputFileListing([
      { type: "image", url: "https://example.test/dir/chart%20one.png" }, { type: "image", url: "http://example.test/a.png" },
      { type: "file", url: "data:application/pdf;base64,JVBERi0=" }, { type: "file", url: "javascript:alert(1)" }, { type: "file", url: "/relative/a.pdf" }
    ]);
    expect(listing.droppedUrls).toBe(4);
    expect(listing.files).toEqual([{ index: 0, name: "chart one.png", mediaType: "application/octet-stream", size: null, sha256: null, source: "url", url: "https://example.test/dir/chart%20one.png" }]);
    expect(runOutputFileBytes([{ type: "image", url: "https://example.test/a.png" }], 0)).toBeUndefined();
  });

  it("applies the count cap: the 11th small file is listed as too_many", () => {
    const files = runOutputFiles(Array.from({ length: 11 }, (_, i) => small(i)));
    expect(files).toHaveLength(11);
    expect(files.slice(0, 10).every(f => f.notServable === undefined)).toBe(true);
    expect(files[10]).toMatchObject({ index: 10, notServable: { reason: "too_many" } });
    expect(files[10]?.notServable).not.toHaveProperty("limitBytes");
  });

  it("applies the per-file cap without decoding: 20 MiB + 1 is too_large with a null sha256", () => {
    const big = Buffer.alloc(20 * MiB + 1, 1);
    const [entry] = runOutputFiles([file("big.bin", big, "application/octet-stream")]);
    expect(entry).toMatchObject({ index: 0, sha256: null, notServable: { reason: "too_large", limitBytes: 20971520 } });
    expect(runOutputFileBytes([file("big.bin", big, "application/octet-stream")], 0)).toBeUndefined();
  });

  it("applies the total cap: files past 25 MiB in all are total_too_large", () => {
    const chunk = Buffer.alloc(10 * MiB, 2);
    const files = runOutputFiles([file("a.bin", chunk), file("b.bin", chunk), file("c.bin", chunk)]);
    expect(files.map(f => f.notServable?.reason)).toEqual([undefined, undefined, "total_too_large"]);
    expect(files[2]?.notServable?.limitBytes).toBe(25 * MiB);
  });

  it("lists damaged base64 as not servable with null size and sha256", () => {
    const [entry] = runOutputFiles([{ type: "file", data: "@@not base64@@", mimeType: "application/pdf", filename: "x.pdf" }]);
    expect(entry).toMatchObject({ index: 0, size: null, sha256: null, mediaType: "application/octet-stream", notServable: { reason: "damaged" } });
  });

  it("reads the type from the bytes, never from the declared type alone", () => {
    const [png, html, svg] = runOutputFiles([
      file("p.txt", PNG, "text/html"), file("h.html", Buffer.from("<html><script>1</script></html>"), "text/html"),
      file("s.svg", Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"), "image/svg+xml")
    ]);
    expect(png?.mediaType).toBe("image/png");
    expect(html?.mediaType).toBe("application/octet-stream");
    expect(svg?.mediaType).toBe("application/octet-stream");
  });

  it("sanitizes the file name", () => {
    const [entry] = runOutputFiles([image("../evil<b>.png")]);
    expect(entry?.name).not.toMatch(/[/\\<>]|\.\./);
    expect(entry?.name.endsWith(".png")).toBe(true);
  });

  it("returns an empty listing for outputs that are not content", () => {
    for (const output of [undefined, null, "text", 3, {}, { content: "text" }, { answer: [image("a.png")] }, []]) {
      expect(runOutputFileListing(output)).toEqual({ files: [], droppedUrls: 0 });
    }
  });

  it("accepts an object whose own content is a part array", () => {
    expect(runOutputFiles({ content: [image("a.png")] }).map(f => f.name)).toEqual(["a.png"]);
  });

  it("ignores getter and inherited fields", () => {
    const getter = { type: "image", mimeType: "image/png", filename: "g.png", get data() { throw new Error("getter read"); } };
    expect(runOutputFiles([getter])).toEqual([]);
    const inherited = Object.create({ type: "image", data: b64(PNG), filename: "i.png" });
    expect(runOutputFiles([inherited])).toEqual([]);
    expect(runOutputFiles(Object.create({ content: [image("a.png")] }))).toEqual([]);
    const trap = { get content(): unknown { throw new Error("getter read"); } };
    expect(runOutputFiles(trap)).toEqual([]);
  });
});

describe("runOutputFileBytes", () => {
  const output = [image("a.png"), { type: "image", url: "https://example.test/a.png" }, ...Array.from({ length: 10 }, (_, i) => small(i))];
  it("returns name, type and the decoded bytes of a servable file", () => {
    const got = runOutputFileBytes(output, 0);
    expect(got).toMatchObject({ name: "a.png", mediaType: "image/png" });
    expect(Buffer.from(got!.data).equals(PNG)).toBe(true);
    expect(sha(got!.data)).toBe(runOutputFiles(output)[0]?.sha256);
  });
  it("is undefined for url, not servable, unknown, negative and non-integer indexes", () => {
    expect(runOutputFileBytes(output, 1)).toBeUndefined(); // url
    expect(runOutputFileBytes(output, 11)).toBeUndefined(); // the 11th file part holding data is too_many
    for (const index of [99, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(runOutputFileBytes(output, index)).toBeUndefined();
    expect(runOutputFileBytes("text", 0)).toBeUndefined();
  });
});
