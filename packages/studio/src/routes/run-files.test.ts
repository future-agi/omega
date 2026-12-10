// GET /studio/v1/runs/{id} lists a succeeded run's output files; GET /studio/v1/runs/{id}/files/{index} serves their bytes.
// Real HTTP, runner and SQLite; the outputs are fixed tool results, no model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channelFilename, splitReplyOutput } from "@omega/core/run-output-files";
import { maskKnownCredentialValues, REDACTED_PLACEHOLDER } from "@omega/core";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, InMemoryTraceSink, type OmegaWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("chart")]);
const PDF = Buffer.from("%PDF-1.7 report");
const HTML = Buffer.from("<html><script>alert(1)</script></html>");
const SVG = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>1</script></svg>");
const PLANTED = "fixture-planted-run-file-credential-7c1e9a";
const PLANTED_ENV = "OMEGA_RUN_FILES_FIXTURE_API_KEY";
// A manifest env value: Studio's reply redactor masks it in every answer it sends.
const MANIFEST = "manifest-run-file-value-5d2b";
const NOT_FOUND = "{\"error\":{\"code\":\"not_found\",\"message\":\"Not found\"}}";
const part = (type: string, filename: string, bytes: Buffer, mimeType: string) => ({ type, data: bytes.toString("base64"), mimeType, filename });

const OUTPUTS: Record<string, unknown> = {
  files: [{ type: "text", text: "Here you go" }, part("image", "chart.png", PNG, "image/png"), { type: "image", url: "https://example.test/dir/remote.png" },
    part("file", "report.pdf", PDF, "application/pdf"), { type: "image", url: "http://example.test/dropped.png" }],
  markup: [part("file", "page.html", HTML, "text/html"), part("file", "pic.svg", SVG, "image/svg+xml"), part("file", "sneaky.txt", HTML, "text/plain"),
    part("file", "disguised.png", PNG, "text/html"), part("file", "résumé \"q\".pdf", PDF, "application/pdf")],
  many: Array.from({ length: 11 }, (_, i) => part("file", `n${i}.pdf`, PDF, "application/pdf")),
  empty: [{ type: "text", text: "no files" }],
  // File names holding a lone UTF-16 surrogate (a high one alone, a low one first, a high one last).
  surrogate: [part("file", "bad\uD800name.pdf", PDF, "application/pdf"), part("file", "\uDC00lead.pdf", PDF, "application/pdf"),
    part("file", "tail\uD83D", PDF, "application/pdf")],
  // A known credential value (the environment variable below holds it) in a file name and in a text file's bytes.
  manifest: [part("file", `notes-${MANIFEST}.txt`, Buffer.from(`token=${MANIFEST}\n`), "text/plain"),
    part("image", "chart.png", Buffer.concat([PNG, Buffer.from(MANIFEST), Buffer.from([0xff, 0x00])]), "image/png")],
  secret: [part("file", `notes-${PLANTED}.txt`, Buffer.from(`token=${PLANTED}\n`), "text/plain"), part("image", "chart.png", PNG, "image/png")],
  // Names that look like paths, quotes, a line break and a header splitter: the name is sanitized, no path is read.
  paths: [part("file", "../../etc/passwd", PDF, "application/pdf"), part("file", "a\"b\\c\r\nx-injected: 1.pdf", PDF, "application/pdf"),
    part("file", "C:\\Windows\\win.ini", PDF, "application/pdf"), { type: "file", url: "file:///etc/passwd" }, { type: "file", url: "https://example.test/x/y.pdf" }]
};
let release: () => void = () => undefined;
let gate = new Promise<void>(resolve => { release = resolve; });

function project(dir: string, secretValues: readonly string[] = []): StudioProject {
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const entry = (id: string, definition: OmegaWorkflow): StudioProjectEntry => ({
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  });
  const flow = (id: string, execute: () => Promise<unknown>) => entry(id, defineWorkflow({
    id, name: id, steps: [inputStep("input"), toolStep("make", tool({ name: `make-${id}`, description: "Fixed output.", inputSchema: { type: "object", additionalProperties: true }, execute }), { arguments: {} }), outputStep("final")]
  }));
  return {
    name: "run-files", root: dir, source: "manifest", secretValues: [...secretValues],
    entries: [...Object.entries(OUTPUTS).map(([id, value]) => flow(id, async () => value)),
      flow("hold", async () => { await gate; return OUTPUTS.files; }), flow("fail", async () => { throw new Error("fixture failure"); })]
  };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { release(); gate = new Promise<void>(resolve => { release = resolve; }); for (const close of cleanups.splice(0).reverse()) await close(); });
async function start(secretValues: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-run-files-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server: StudioServerHandle = await startStudioServer({ project: project(dir, secretValues), devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const get = (suffix: string) => fetch(`${server.url}/studio/v1/runs/${suffix}`, { headers: { authorization: `Bearer ${server.token}` } });
  const view = async (id: string) => (await (await get(encodeURIComponent(id))).json()) as { status: string; output?: unknown; files?: unknown[]; filesDroppedUrls?: number };
  const runOf = async (entryId: string) => { const run = await client.run({ entry: entryId, input: "go" }); return run.id; };
  return { server, client, get, view, runOf };
}
async function expectNotFound(response: Response) {
  const text = await response.text();
  expect([response.status, text]).toEqual([404, NOT_FOUND]);
  expect(response.headers.get("content-type")).toMatch(/^application\/json/);
}

describe("run view files", { timeout: 40_000 }, () => {
  it("lists the files of a succeeded run with exact JSON, and the dropped url count", async () => {
    const f = await start(), id = await f.runOf("files"), view = await f.view(id);
    expect(view.status).toBe("succeeded");
    expect(view.files).toEqual([
      { index: 0, name: "chart.png", mediaType: "image/png", size: PNG.length, sha256: "SHA_PNG", source: "inline" },
      { index: 1, name: "remote.png", mediaType: "application/octet-stream", size: null, sha256: null, source: "url", url: "https://example.test/dir/remote.png" },
      { index: 2, name: "report.pdf", mediaType: "application/pdf", size: PDF.length, sha256: "SHA_PDF", source: "inline" }
    ].map(entry => ({ ...entry, sha256: entry.sha256 === "SHA_PNG" ? sha(PNG) : entry.sha256 === "SHA_PDF" ? sha(PDF) : entry.sha256 })));
    expect(view.filesDroppedUrls).toBe(1);
  });
  it("lists an empty files array (and no filesDroppedUrls) for a succeeded run without files", async () => {
    const f = await start(), view = await f.view(await f.runOf("empty"));
    expect(view.files).toEqual([]);
    expect(view).not.toHaveProperty("filesDroppedUrls");
  });
  it("lists no files while the run is running, and none when it failed", async () => {
    const f = await start();
    const running = await f.client.run({ entry: "hold", input: "go" }, { background: true });
    expect((await f.view(running.id)).files).toEqual([]);
    expect((await f.view(running.id)).status).not.toBe("succeeded");
    await expectNotFound(await f.get(`${running.id}/files/0`));
    release();
    await expect.poll(async () => (await f.view(running.id)).status).toBe("succeeded");
    expect((await f.view(running.id)).files).toHaveLength(3);
    const failed = await f.client.run({ entry: "fail", input: "go" }, { background: true });
    await expect.poll(async () => (await f.view(failed.id)).status).toBe("failed");
    expect((await f.view(failed.id)).files).toEqual([]);
    await expectNotFound(await f.get(`${failed.id}/files/0`));
  });
});

describe("GET /studio/v1/runs/{runId}/files/{index}", { timeout: 40_000 }, () => {
  it("serves the bytes with a sniffed type and attachment headers", async () => {
    const f = await start(), id = await f.runOf("files");
    const response = await f.get(`${id}/files/0`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(PNG)).toBe(true);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toBe("attachment; filename=\"chart.png\"; filename*=UTF-8''chart.png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-length")).toBe(String(PNG.length));
    const pdf = await f.get(`${id}/files/2`);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await pdf.arrayBuffer()).equals(PDF)).toBe(true);
  });
  it("serves renderable markup as application/octet-stream", async () => {
    const f = await start(), id = await f.runOf("markup");
    const types: Array<string | null> = [];
    for (const index of [0, 1, 2]) {
      const response = await f.get(`${id}/files/${index}`);
      expect(response.status).toBe(200);
      types.push(response.headers.get("content-type"));
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-disposition")).toMatch(/^attachment; /);
      await response.arrayBuffer();
    }
    expect(types).toEqual(["application/octet-stream", "application/octet-stream", "application/octet-stream"]);
    const disguised = await f.get(`${id}/files/3`);
    expect(disguised.headers.get("content-type")).toBe("image/png"); // the bytes decide, not the declared text/html
    await disguised.arrayBuffer();
  });
  it("encodes a non-ASCII name in content-disposition", async () => {
    const f = await start(), id = await f.runOf("markup");
    const response = await f.get(`${id}/files/4`);
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toMatch(/^attachment; filename="[\x20-\x7E]*"; filename\*=UTF-8''[A-Za-z0-9%._~!-]+$/);
    expect(disposition.match(/filename="([^"]*)"/)?.[1]).not.toMatch(/[\\]/);
    expect(disposition).toContain("%C3%A9");
    await response.arrayBuffer();
  });
  it("serves a name with a lone surrogate as a well-formed attachment name, and its 404s stay the one body", async () => {
    const f = await start(), id = await f.runOf("surrogate"), view = await f.view(id);
    const listed = view.files as Array<{ index: number; name: string }>;
    expect(listed.map((file) => file.name)).toEqual(["bad\uD800name.pdf", "\uDC00lead.pdf", channelFilename("tail\uD83D", "file", "application/pdf")]);
    for (const file of listed) {
      const response = await f.get(`${id}/files/${file.index}`);
      expect(response.status, String(file.index)).toBe(200);
      const disposition = response.headers.get("content-disposition") ?? "";
      expect(disposition, String(file.index)).toMatch(/^attachment; filename="[\x20-\x7E]*"; filename\*=UTF-8''[A-Za-z0-9%._~!-]+$/);
      const encoded = disposition.match(/filename\*=UTF-8''(.*)$/)?.[1] ?? "";
      // The listed name, with each lone surrogate as U+FFFD (EF BF BD in UTF-8).
      expect(decodeURIComponent(encoded), String(file.index)).toBe(file.name.toWellFormed());
      expect(encoded, String(file.index)).toContain("%EF%BF%BD");
      expect(Buffer.from(await response.arrayBuffer()).equals(PDF), String(file.index)).toBe(true);
    }
    expect((await f.get(`${id}/files/0`)).headers.get("content-disposition")).toBe("attachment; filename=\"bad_name.pdf\"; filename*=UTF-8''bad%EF%BF%BDname.pdf");
    for (const index of ["3", "9", "", "01", "-1"]) await expectNotFound(await f.get(`${id}/files/${index}`));
    await expectNotFound(await f.get("no-such-run/files/0"));
  });
  it("answers one identical 404 for unknown runs, unknown and malformed indexes", async () => {
    const f = await start(), id = await f.runOf("files");
    await expectNotFound(await f.get("no-such-run/files/0"));
    await expectNotFound(await f.get(`${id}/files/9`));
    for (const bad of ["01", "-1", "x", "1e3", "0x1", "1.5", "", "1234567890"]) await expectNotFound(await f.get(`${id}/files/${bad}`));
  });
  it("answers a url entry with the one not-found 404 (no code, url or count of its own)", async () => {
    const f = await start(), id = await f.runOf("files");
    await expectNotFound(await f.get(`${id}/files/1`));
  });
  it("answers a file past the count cap with 404 run_file_not_served (a run of 20 MiB is too slow to store in a test; core pins too_large)", async () => {
    const f = await start(), id = await f.runOf("many");
    expect((await f.get(`${id}/files/9`)).status).toBe(200);
    const response = await f.get(`${id}/files/10`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "run_file_not_served", message: "File 10 of this run is not served: the output has more than 10 files.", details: { index: 10, reason: "too_many" } } });
  });
  it("the client reads a file by run and index", async () => {
    const f = await start(), id = await f.runOf("files");
    const client = f.client as unknown as { getRunFile(id: string, index: number): Promise<{ name: string; mediaType: string; data: Uint8Array }> };
    const got = await client.getRunFile(id, 2);
    expect(got).toMatchObject({ name: "report.pdf", mediaType: "application/pdf" });
    expect(Buffer.from(got.data).equals(PDF)).toBe(true);
    await expect(client.getRunFile(id, 7)).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});

describe("getRunFile security conditions", { timeout: 60_000 }, () => {
  it("(a) admits and refuses the same identities as GET /studio/v1/runs/{runId}, with the same status and body", async () => {
    const f = await start(), id = await f.runOf("files");
    const url = new URL(f.server.url);
    const ask = (pathname: string, headers: Record<string, string>) => raw(url, pathname, headers);
    const identities: Array<[string, Record<string, string>]> = [
      ["the token", { authorization: `Bearer ${f.server.token}` }],
      ["no token", {}],
      ["a wrong token", { authorization: `Bearer ${"x".repeat(43)}` }],
      ["the token in the query", {}],
      ["a foreign Origin with the token", { authorization: `Bearer ${f.server.token}`, origin: "https://evil.example" }],
      ["a foreign Origin without the token", { origin: "https://evil.example" }],
      ["a foreign Host with the token", { authorization: `Bearer ${f.server.token}`, host: "evil.example" }]
    ];
    for (const [label, headers] of identities) {
      const query = label === "the token in the query" ? `?t=${f.server.token}` : "";
      const run = await ask(`/studio/v1/runs/${id}${query}`, headers);
      const file = await ask(`/studio/v1/runs/${id}/files/0${query}`, headers);
      if (run.status === 200) {
        expect(file.status, label).toBe(200);
        expect(Buffer.from(file.body).equals(PNG), label).toBe(true);
      } else {
        expect([file.status, file.text], label).toEqual([run.status, run.text]);
      }
    }
    // An unknown run: the run read answers its 404 and the file read the one not-found body.
    const unknownRun = await ask("/studio/v1/runs/no-such-run", { authorization: `Bearer ${f.server.token}` });
    expect(unknownRun.status).toBe(404);
    const unknownFile = await ask("/studio/v1/runs/no-such-run/files/0", { authorization: `Bearer ${f.server.token}` });
    expect([unknownFile.status, unknownFile.text]).toEqual([404, NOT_FOUND]);
  });

  it("(b) answers negative, non-integer, padded, past-the-end and url indexes with the one not-found 404, byte for byte", async () => {
    const f = await start(), id = await f.runOf("files");
    const bad = ["-1", "-0", "1.5", "1e2", "01", "00", "0x1", "%201", "1%20", "+1", "1%00", "%E2%80%8B1", "１", "0b1", "1_0", "Infinity", "NaN", "9".repeat(10)];
    for (const index of bad) {
      const response = await f.get(`${id}/files/${index}`);
      expect([response.status, await response.text()], index).toEqual([404, NOT_FOUND]);
    }
    // Past the end (the run has three files), the url entry (index 1), and a run with no files.
    for (const index of ["3", "4", "99", "999999999", "1"]) {
      const response = await f.get(`${id}/files/${index}`);
      expect(response.headers.get("content-type"), index).toMatch(/^application\/json/);
      expect([response.status, await response.text()], index).toEqual([404, NOT_FOUND]);
    }
    const empty = await f.runOf("empty");
    await expectNotFound(await f.get(`${empty}/files/0`));
    // The paths fixture: index 3 is a file: url (dropped, so unlisted), index 4 an https url entry.
    const paths = await f.runOf("paths");
    for (const index of ["3", "4", "5"]) await expectNotFound(await f.get(`${paths}/files/${index}`));
  });

  it("(c) builds no path or address from the run id or index: nothing is fetched and the index only picks a list position", async () => {
    const f = await start();
    const files = await f.runOf("files"), paths = await f.runOf("paths");
    const transport = vi.spyOn(globalThis, "fetch");
    const outbound = () => transport.mock.calls.map(([target]) => String(target instanceof Request ? target.url : target)).filter(target => !target.startsWith(f.server.url));
    for (const suffix of [`${files}/files/1`, `${paths}/files/3`, `${paths}/files/4`, `${encodeURIComponent("../../etc")}/files/0`, `${encodeURIComponent("/etc/passwd")}/files/0`,
      `${encodeURIComponent("https://example.test/x")}/files/0`, `${files}/files/${encodeURIComponent("../0")}`, `${files}/files/${encodeURIComponent("/etc/passwd")}`]) {
      await expectNotFound(await f.get(suffix));
    }
    expect(outbound()).toEqual([]);
    // A name shaped like a path is the sanitized last segment; the bytes are the part's own, whatever the name says.
    const passwd = await f.get(`${paths}/files/0`);
    expect(passwd.status).toBe(200);
    expect(passwd.headers.get("content-disposition")).toBe("attachment; filename=\"passwd\"; filename*=UTF-8''passwd");
    expect(Buffer.from(await passwd.arrayBuffer()).equals(PDF)).toBe(true);
    const windows = await f.get(`${paths}/files/2`);
    expect(windows.headers.get("content-disposition")).toBe("attachment; filename=\"win.ini\"; filename*=UTF-8''win.ini");
    expect(Buffer.from(await windows.arrayBuffer()).equals(PDF)).toBe(true);
    expect(outbound()).toEqual([]);
    // The handler reads the run (the same reader as getRun) and the listing; it opens no file and no address of its own.
    const source = await readFile(fileURLToPath(new URL("./runs.ts", import.meta.url)), "utf8");
    const handler = source.slice(source.indexOf("async function getRunFile("), source.indexOf("export const runsRoutes"));
    expect(handler).toContain("readRunView(context.state, runId)");
    for (const token of ["node:fs", "readFile", "createReadStream", "open(", "path.", "fetch(", "new URL(", "import(", "require(", "http.request", "process.cwd"]) {
      expect(handler.includes(token), token).toBe(false);
    }
    const library = await readFile(fileURLToPath(new URL("../../../core/src/run-output-files.ts", import.meta.url)), "utf8");
    expect([...library.matchAll(/^import .* from "([^"]+)";$/gm)].map(match => match[1])).toEqual(["node:crypto", "./provider-secret-mask.js"]);
    expect(/\bfetch\(|node:fs|node:http|node:net|readFile/.test(library)).toBe(false);
  });

  it("(d) sends attachment with the sanitized RFC 6266 name, nosniff, no-store and a safe type", async () => {
    const f = await start();
    const paths = await f.runOf("paths");
    const tricky = await f.get(`${paths}/files/1`);
    expect(tricky.status).toBe(200);
    const disposition = tricky.headers.get("content-disposition") ?? "";
    expect(disposition).toBe("attachment; filename=\"cx-injected: 1.pdf\"; filename*=UTF-8''cx-injected%3A%201.pdf");
    expect(tricky.headers.get("x-injected")).toBeNull();
    expect(tricky.headers.get("x-content-type-options")).toBe("nosniff");
    expect(tricky.headers.get("cache-control")).toBe("no-store");
    await tricky.arrayBuffer();
    const markup = await f.runOf("markup");
    for (const index of [0, 1, 2, 3, 4]) {
      const response = await f.get(`${markup}/files/${index}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition"), String(index)).toMatch(/^attachment; filename="[\x20-\x7E]*"; filename\*=UTF-8''[A-Za-z0-9%._~!-]+$/);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const type = response.headers.get("content-type") ?? "";
      expect(["image/png", "application/pdf", "application/octet-stream"], `${index}: ${type}`).toContain(type);
      expect(type).not.toMatch(/html|xml|svg|javascript|css|multipart/);
      await response.arrayBuffer();
    }
  });

  it("(f) passes the reply's redaction like every other answer: a manifest value in a file's bytes or name is masked", async () => {
    const f = await start([MANIFEST]), id = await f.runOf("manifest");
    const text = await f.get(`${id}/files/0`);
    expect(text.status).toBe(200);
    const body = Buffer.from(await text.arrayBuffer());
    expect(body.toString("utf8")).toBe(`token=${REDACTED_PLACEHOLDER}\n`);
    expect(text.headers.get("content-length")).toBe(String(body.byteLength));
    expect([...text.headers.values()].join("\n")).not.toContain(MANIFEST);
    expect(text.headers.get("content-disposition")).toContain(REDACTED_PLACEHOLDER);
    const image = await f.get(`${id}/files/1`);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer()).equals(Buffer.concat([PNG, Buffer.from(REDACTED_PLACEHOLDER), Buffer.from([0xff, 0x00])]))).toBe(true);
    // The run view the same reply sends masks the listed name too.
    expect(JSON.stringify(await f.view(id))).not.toContain(MANIFEST);
  });

  it("(e) serves the bytes and the name channel files-out sends, with the same credential masking", async () => {
    vi.stubEnv(PLANTED_ENV, PLANTED);
    try {
      expect(maskKnownCredentialValues(`x ${PLANTED} y`)).not.toContain(PLANTED);
      const f = await start(), id = await f.runOf("secret");
      const view = await f.view(id);
      const channel = splitReplyOutput(view.output);
      expect(channel?.files).toHaveLength(2);
      const listed = view.files as Array<{ index: number; name: string; size: number; sha256: string }>;
      for (const [index, sent] of channel!.files.entries()) {
        const response = await f.get(`${id}/files/${index}`);
        expect(response.status).toBe(200);
        const bytes = Buffer.from(await response.arrayBuffer());
        expect(bytes.equals(Buffer.from(sent.data)), String(index)).toBe(true);
        const name = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''(.*)$/)?.[1];
        expect(decodeURIComponent(name ?? ""), String(index)).toBe(sent.filename);
        expect(listed[index]).toMatchObject({ index, name: sent.filename, size: sent.data.byteLength, sha256: sha(sent.data) });
      }
      // The name is masked exactly as the channel sanitizer masks it; the planted value is in neither header nor listing.
      expect(channel!.files[0]!.filename).toBe(channelFilename(`notes-${PLANTED}.txt`, "file", "text/plain"));
      expect(channel!.files[0]!.filename).not.toContain(PLANTED);
      expect(JSON.stringify(view.files)).not.toContain(PLANTED);
      const first = await f.get(`${id}/files/0`);
      expect([...first.headers.values()].join("\n")).not.toContain(PLANTED);
      // The text bytes are what the channel path sends for this output: the run output as Studio stores it.
      // Files-out masks the name and sends the bytes as the output holds them; the route serves the same bytes, which GET /studio/v1/runs/{runId}
      // already returns in `output`, so the file read shows nothing the run read does not.
      const text = Buffer.from(await first.arrayBuffer()).toString("utf8");
      expect(text).toBe(Buffer.from(channel!.files[0]!.data).toString("utf8"));
      const output = view.output as Array<{ data: string }> | { content: Array<{ data: string }> };
      expect(text).toBe(Buffer.from((Array.isArray(output) ? output : output.content)[0]!.data, "base64").toString("utf8"));
    } finally { vi.unstubAllEnvs(); }
  });
});

function raw(base: URL, pathname: string, headers: Record<string, string>): Promise<{ status: number; text: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: base.hostname, port: base.port, path: pathname, method: "GET", headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => { const body = Buffer.concat(chunks); resolve({ status: response.statusCode ?? 0, text: body.toString("utf8"), body }); });
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end();
  });
}

import { createHash } from "node:crypto";
function sha(bytes: Uint8Array) { return createHash("sha256").update(bytes).digest("hex"); }
