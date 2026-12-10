import { describe, expect, it } from "vitest";
import type { LoadedDocument } from "./document-loaders.js";

// Loaded by name, so that before the module exists every test fails by its own name. Options are loose on purpose:
// several cases pass values of the wrong type.
type LoadFunction = (options: Record<string, unknown>) => Promise<LoadedDocument[]>;
interface Loaders {
  readonly loadGitHubFiles: LoadFunction;
  readonly loadNotionPages: LoadFunction;
  readonly loadGoogleDriveFiles: LoadFunction;
  readonly loadMicrosoft365Files: LoadFunction;
  readonly SaasDocumentLoaderError: abstract new (...args: never[]) => Error;
}
const loaders = (): Promise<Loaders> => import("./saas-document-loaders.js") as unknown as Promise<Loaders>;
type Skip = { id: string; reason: string };

interface Recorded { readonly url: string; readonly method: string; readonly body: unknown }
type Handler = (request: Recorded) => Response | Promise<Response>;

function reply(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
function plain(value: string): Response {
  return new Response(value, { status: 200, headers: { "content-type": "text/plain" } });
}
/** A fetch stand-in that records every request and answers from `handler`. */
function stand(handler: Handler): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Recorded = {
      url: String(input), method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? (init.body.startsWith("{") ? JSON.parse(init.body) : init.body) : undefined
    };
    calls.push(call);
    return handler(call);
  };
  return { fetch: impl as typeof fetch, calls };
}
const TOKEN = "test-token";
const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64");

// ---- GitHub ------------------------------------------------------------------------------------------------------

type Tree = Record<string, { dir: Array<[string, "file" | "dir"]> } | { file: string | Buffer } | { gone: true }>;
function githubHandler(tree: Tree): Handler {
  return (request) => {
    const match = /\/contents\/([^?]*)/u.exec(request.url);
    const path = decodeURIComponent(match?.[1] ?? "");
    const node = tree[path];
    if (node === undefined) return reply({ message: "Not Found" }, 404);
    if ("dir" in node) {
      return reply(node.dir.map(([name, type]) => ({ name, path: path === "" ? name : `${path}/${name}`, type, size: 1 })));
    }
    if ("gone" in node) return reply({ type: "file", path, sha: "sha-gone", size: 9, content: null, encoding: "none" });
    return reply({ type: "file", path, sha: `sha-${path}`, size: node.file.length, content: b64(node.file), encoding: "base64" });
  };
}
const REPO: Tree = {
  "": { dir: [["README.md", "file"], ["notes.md", "file"], ["logo.png", "file"], ["src", "dir"]] },
  "README.md": { file: "# Readme\nhello" },
  "notes.md": { gone: true },
  "logo.png": { file: Buffer.from([0x89, 0x50, 0x00, 0x01]) },
  src: { dir: [["a.ts", "file"]] },
  "src/a.ts": { file: "export const a = 1;" }
};

describe("saas document loaders", () => {
  it("loadGitHubFiles walks a repository and returns each text file with its path, ref and sha", async () => {
    const { loadGitHubFiles } = await loaders();
    const fake = stand(githubHandler(REPO));
    const docs: LoadedDocument[] = await loadGitHubFiles({ owner: "o", repo: "r", ref: "main", token: TOKEN, fetch: fake.fetch });
    expect(docs.map((doc) => doc.metadata.path)).toEqual(["README.md", "src/a.ts"]);
    expect(docs[0]).toEqual({
      pageContent: "# Readme\nhello",
      metadata: { loader: "github", source: "https://github.com/o/r/blob/main/README.md", repository: "o/r", path: "README.md", ref: "main", sha: "sha-README.md", size: 14 }
    });
    expect(docs[1]!.metadata.source).toBe("https://github.com/o/r/blob/main/src/a.ts");
    expect(fake.calls.every((call) => call.method === "GET" && call.url.includes("ref=main"))).toBe(true);
    const noRef: LoadedDocument[] = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: stand(githubHandler(REPO)).fetch, path: "src" });
    expect(noRef).toHaveLength(1);
    expect(noRef[0]!.metadata.source).toBe("https://github.com/o/r/blob/HEAD/src/a.ts");
    expect(noRef[0]!.metadata).not.toHaveProperty("ref");
  });

  it("loadGitHubFiles keeps only the given extensions and skips binary and unavailable files", async () => {
    const { loadGitHubFiles } = await loaders();
    const skips: Array<{ id: string; reason: string }> = [];
    const docs: LoadedDocument[] = await loadGitHubFiles({
      owner: "o", repo: "r", token: TOKEN, fetch: stand(githubHandler(REPO)).fetch, extensions: [".MD", ".png"], onSkip: (skip: { id: string; reason: string }) => skips.push(skip)
    });
    expect(docs.map((doc) => doc.metadata.path)).toEqual(["README.md"]);
    expect(skips).toEqual(expect.arrayContaining([
      { id: "notes.md", reason: "no_text" }, { id: "logo.png", reason: "binary" }, { id: "src/a.ts", reason: "filtered" }
    ]));
    expect(skips).toHaveLength(3);
  });

  it("loadGitHubFiles stops at maxFiles and throws max_requests at maxRequests", async () => {
    const { loadGitHubFiles, SaasDocumentLoaderError } = await loaders();
    const many: Tree = { "": { dir: [1, 2, 3, 4, 5].map((n) => [`f${n}.txt`, "file"] as [string, "file"]) } };
    for (let n = 1; n <= 5; n += 1) many[`f${n}.txt`] = { file: `file ${n}` };
    const fake = stand(githubHandler(many));
    const docs: LoadedDocument[] = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: fake.fetch, maxFiles: 2 });
    expect(docs.map((doc) => doc.metadata.path)).toEqual(["f1.txt", "f2.txt"]);
    expect(fake.calls).toHaveLength(3);
    const capped = stand(githubHandler(many));
    const error = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: capped.fetch, maxRequests: 2 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SaasDocumentLoaderError);
    expect(error).toMatchObject({ code: "max_requests", loader: "github" });
    expect(capped.calls).toHaveLength(2);
  });

  // ---- Notion ----------------------------------------------------------------------------------------------------

  const P1 = "11111111-1111-1111-1111-111111111111";
  const P2 = "22222222-2222-2222-2222-222222222222";
  const SOURCE = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const rich = (content: string) => [{ type: "text", text: { content, link: null }, plain_text: content, href: null }];
  const pageRecord = (id: string, title: string) => ({
    object: "page", id, url: `https://www.notion.so/${id}`, last_edited_time: "2026-11-01T09:00:00.000Z",
    parent: { type: "workspace", workspace: true },
    properties: { title: { id: "title", type: "title", title: rich(title) }, source: { id: "s", type: "rich_text", rich_text: rich("not the url") } }
  });
  function notionHandler(extra: { truncate?: boolean } = {}): Handler {
    return (request) => {
      if (request.url.endsWith(`/data_sources/${SOURCE}/query`)) {
        const body = request.body as { start_cursor?: string; page_size: number };
        expect(body.page_size).toBe(100);
        return body.start_cursor === undefined
          ? reply({ object: "list", results: [pageRecord(P1, "One")], next_cursor: "c2", has_more: true })
          : reply({ object: "list", results: [pageRecord(P2, "Two")], next_cursor: null, has_more: false });
      }
      const blocks = /\/blocks\/([^/]+)\/children/u.exec(request.url);
      if (blocks !== null) {
        const id = blocks[1]!;
        const lines = extra.truncate === true ? [`${id.slice(0, 2)} a`, `${id.slice(0, 2)} b`, `${id.slice(0, 2)} c`] : [`text of ${id.slice(0, 2)}`];
        return reply({
          object: "list", has_more: false, next_cursor: null,
          results: lines.map((line, index) => ({ object: "block", id: `b${index}${id.slice(2)}`, type: "paragraph", has_children: false, paragraph: { rich_text: rich(line) } }))
        });
      }
      const page = /\/pages\/([^/?]+)/u.exec(request.url);
      if (page !== null) return reply(pageRecord(page[1]!, page[1] === P1 ? "One" : "Two"));
      return reply({ message: "no route" }, 404);
    };
  }

  it("loadNotionPages loads every row of a data source across cursors with properties nested in metadata", async () => {
    const { loadNotionPages } = await loaders();
    const fake = stand(notionHandler());
    const docs: LoadedDocument[] = await loadNotionPages({ token: TOKEN, fetch: fake.fetch, dataSourceId: SOURCE });
    expect(docs.map((doc) => doc.pageContent)).toEqual(["text of 11", "text of 22"]);
    expect(docs[0]!.metadata).toMatchObject({
      loader: "notion", source: `https://www.notion.so/${P1}`, pageId: P1, title: "One", lastEditedTime: "2026-11-01T09:00:00.000Z"
    });
    expect(docs[0]!.metadata.source).not.toBe("not the url");
    expect(docs[0]!.metadata.properties).toMatchObject({ source: expect.anything() });
    const without: LoadedDocument[] = await loadNotionPages({ token: TOKEN, fetch: stand(notionHandler()).fetch, dataSourceId: SOURCE, includeProperties: false });
    expect(without[0]!.metadata).not.toHaveProperty("properties");
  });

  it("loadNotionPages loads pageIds and marks a cut page truncated", async () => {
    const { loadNotionPages } = await loaders();
    const docs: LoadedDocument[] = await loadNotionPages({ token: TOKEN, fetch: stand(notionHandler({ truncate: true })).fetch, pageIds: [P2], maxBlocks: 2 });
    expect(docs).toHaveLength(1);
    expect(docs[0]!.metadata).toMatchObject({ pageId: P2, truncated: true });
  });

  // ---- Google Drive ----------------------------------------------------------------------------------------------

  const FOLDER = "application/vnd.google-apps.folder";
  const file = (id: string, name: string, mimeType: string) => ({ id, name, mimeType, modifiedTime: "2026-10-01T00:00:00Z", webViewLink: `https://drive.example/${id}` });
  function driveHandler(): Handler {
    return (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/drive/v3/files") {
        const q = url.searchParams.get("q") ?? "";
        if (q.startsWith("'root1' in parents")) {
          return reply({ files: [file("doc1", "Plan", "application/vnd.google-apps.document"), file("sheet1", "Sheet", "application/vnd.google-apps.spreadsheet"),
            file("txt1", "n.txt", "text/plain"), file("img1", "i.png", "image/png"), file("sub1", "Sub", FOLDER)] });
        }
        if (q.startsWith("'sub1' in parents")) return reply({ files: [file("doc2", "Nested", "application/vnd.google-apps.document")] });
      }
      const id = /\/files\/([^/?]+)(\/export)?/u.exec(path);
      if (id !== null && id[2] === "/export") return plain(`${url.searchParams.get("mimeType")}:${id[1]}`);
      if (id !== null && url.searchParams.get("alt") === "media") return plain(`downloaded ${id[1]}`);
      if (id !== null) return reply(file(id[1]!, `n-${id[1]}`, id[1] === "txt1" ? "text/plain" : "application/vnd.google-apps.document"));
      return reply({ error: { message: "no route" } }, 404);
    };
  }

  it("loadGoogleDriveFiles exports Docs as text and Sheets as CSV and downloads text files", async () => {
    const { loadGoogleDriveFiles } = await loaders();
    const skips: Array<{ id: string; reason: string }> = [];
    const docs: LoadedDocument[] = await loadGoogleDriveFiles({
      accessToken: TOKEN, fetch: stand(driveHandler()).fetch, folderId: "root1", recursive: false, onSkip: (skip: { id: string; reason: string }) => skips.push(skip)
    });
    expect(docs.map((doc) => [doc.metadata.fileId, doc.pageContent])).toEqual([
      ["doc1", "text/plain:doc1"], ["sheet1", "text/csv:sheet1"], ["txt1", "downloaded txt1"]
    ]);
    expect(docs[0]!.metadata).toMatchObject({ loader: "google_drive", source: "https://drive.example/doc1", name: "Plan", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-10-01T00:00:00Z" });
    expect(skips).toEqual(expect.arrayContaining([{ id: "img1", reason: "unsupported_type" }]));
    const byId: LoadedDocument[] = await loadGoogleDriveFiles({ accessToken: TOKEN, fetch: stand(driveHandler()).fetch, fileIds: ["doc2"] });
    expect(byId.map((doc) => doc.pageContent)).toEqual(["text/plain:doc2"]);
  });

  it("loadGoogleDriveFiles descends into subfolders when recursive and not when recursive is false", async () => {
    const { loadGoogleDriveFiles } = await loaders();
    const deep = stand(driveHandler());
    const docs: LoadedDocument[] = await loadGoogleDriveFiles({ accessToken: TOKEN, fetch: deep.fetch, folderId: "root1" });
    expect(docs.map((doc) => doc.metadata.fileId)).toEqual(["doc1", "sheet1", "txt1", "doc2"]);
    const flat = stand(driveHandler());
    const top: LoadedDocument[] = await loadGoogleDriveFiles({ accessToken: TOKEN, fetch: flat.fetch, folderId: "root1", recursive: false });
    expect(top.map((doc) => doc.metadata.fileId)).not.toContain("doc2");
    expect(flat.calls.some((call) => call.url.includes("sub1%27") || call.url.includes("sub1'"))).toBe(false);
  });

  it("loadGoogleDriveFiles refuses an unsafe folderId before any request", async () => {
    const { loadGoogleDriveFiles, SaasDocumentLoaderError } = await loaders();
    for (const bad of ["a' or name contains 'x", "", "a b", "x".repeat(257), "../x"]) {
      const fake = stand(driveHandler());
      const error = await loadGoogleDriveFiles({ accessToken: TOKEN, fetch: fake.fetch, folderId: bad }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SaasDocumentLoaderError);
      expect(error).toMatchObject({ code: "invalid_option", loader: "google_drive" });
      expect(fake.calls).toHaveLength(0);
    }
  });

  // ---- Microsoft 365 ---------------------------------------------------------------------------------------------

  function graphHandler(): Handler {
    return (request) => {
      const url = new URL(request.url);
      const item = /\/items\/([^/]+?)(\/content)?$/u.exec(url.pathname);
      if (item === null) return reply({ error: { code: "notFound" } }, 404);
      const id = decodeURIComponent(item[1]!);
      if (item[2] === "/content") return plain(`body of ${id}`);
      if (id === "folder1") return reply({ id, name: "Folder", folder: { childCount: 1 }, webUrl: "https://sp.example/folder" });
      if (id === "bin1") return reply({ id, name: "a.zip", file: { mimeType: "application/zip" }, webUrl: "https://sp.example/a.zip", lastModifiedDateTime: "2026-10-02T00:00:00Z" });
      return reply({ id, name: `${id}.txt`, file: { mimeType: "text/plain" }, webUrl: `https://sp.example/${id}`, lastModifiedDateTime: "2026-10-02T00:00:00Z" });
    };
  }

  it("loadMicrosoft365Files reads itemIds and skips folders and files without text", async () => {
    const { loadMicrosoft365Files } = await loaders();
    const skips: Array<{ id: string; reason: string }> = [];
    const docs: LoadedDocument[] = await loadMicrosoft365Files({
      accessToken: TOKEN, fetch: stand(graphHandler()).fetch, itemIds: ["i1", "folder1", "bin1", "i2"], onSkip: (skip: { id: string; reason: string }) => skips.push(skip)
    });
    expect(docs.map((doc) => doc.pageContent)).toEqual(["body of i1", "body of i2"]);
    expect(docs[0]!.metadata).toMatchObject({
      loader: "microsoft_365", source: "https://sp.example/i1", itemId: "i1", name: "i1.txt", mimeType: "text/plain", lastModifiedDateTime: "2026-10-02T00:00:00Z"
    });
    expect(skips).toEqual([{ id: "folder1", reason: "unsupported_type" }, { id: "bin1", reason: "no_text" }]);
  });

  it("createMicrosoft365Tools with driveId reads a SharePoint library instead of the user's OneDrive", async () => {
    const { createMicrosoft365Tools } = await import("./connectors/microsoft-365.js");
    const fake = stand(graphHandler());
    const tools = createMicrosoft365Tools({ accessToken: TOKEN, fetch: fake.fetch, driveId: "b!Abc-123_x" });
    const read = tools.find((tool) => tool.name === "onedrive_get_file_text")!;
    await read.execute({ itemId: "i1" }, {} as never);
    const search = tools.find((tool) => tool.name === "onedrive_search_files")!;
    await search.execute({ query: "plan" }, {} as never).catch(() => undefined);
    expect(fake.calls[0]!.url).toContain("/drives/b!Abc-123_x/items/i1");
    expect(fake.calls.some((call) => call.url.includes("/drives/b!Abc-123_x/root/search"))).toBe(true);
    expect(fake.calls.every((call) => !call.url.includes("/me/drive"))).toBe(true);
    const own = stand(graphHandler());
    await createMicrosoft365Tools({ accessToken: TOKEN, fetch: own.fetch }).find((tool) => tool.name === "onedrive_get_file_text")!.execute({ itemId: "i1" }, {} as never);
    expect(own.calls[0]!.url).toContain("/me/drive/items/i1");
    for (const bad of ["", "a/b", "a b", "x".repeat(513), 5, "a?b"]) {
      expect(() => createMicrosoft365Tools({ accessToken: TOKEN, driveId: bad as string })).toThrow(TypeError);
    }
  });

  // ---- Shared behavior -------------------------------------------------------------------------------------------

  it("the loaders build only read tools and never send a write request", async () => {
    const { loadGitHubFiles, loadNotionPages, loadGoogleDriveFiles, loadMicrosoft365Files } = await loaders();
    const gh = stand(githubHandler(REPO)), nt = stand(notionHandler()), gd = stand(driveHandler()), ms = stand(graphHandler());
    await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: gh.fetch });
    await loadNotionPages({ token: TOKEN, fetch: nt.fetch, dataSourceId: SOURCE });
    await loadGoogleDriveFiles({ accessToken: TOKEN, fetch: gd.fetch, folderId: "root1", allowSend: true, tools: ["drive_create_file"] });
    await loadMicrosoft365Files({ accessToken: TOKEN, fetch: ms.fetch, itemIds: ["i1"], allowSend: true, tools: ["outlook_send_draft"] });
    for (const call of [...gh.calls, ...gd.calls, ...ms.calls]) expect(call.method).toBe("GET");
    for (const call of nt.calls) expect(call.method === "GET" || (call.method === "POST" && call.url.endsWith("/query"))).toBe(true);
    expect(gd.calls.some((call) => call.url.includes("drive/v3/files") && call.url.includes("upload"))).toBe(false);
  });

  it("connector errors pass through and other failures become request_failed without the message", async () => {
    const { loadGitHubFiles, loadGoogleDriveFiles, SaasDocumentLoaderError } = await loaders();
    const { GitHubApiError } = await import("./connectors/github.js");
    const { GoogleWorkspaceError } = await import("./connectors/google-workspace.js");
    const denied = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: stand(() => reply({ message: "Bad credentials" }, 401)).fetch }).catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(GitHubApiError);
    const drive = await loadGoogleDriveFiles({ accessToken: TOKEN, fetch: stand(() => reply({ error: { message: "x" } }, 403)).fetch, folderId: "root1" }).catch((e: unknown) => e);
    expect(drive).toBeInstanceOf(GoogleWorkspaceError);
    const failing = (async () => { throw new Error("secret-host.internal refused the connection"); }) as unknown as typeof fetch;
    const other = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: failing as never }).catch((e: unknown) => e);
    // The GitHub connector wraps a network failure in its own typed error; a throw from a getToken-style callback is not typed.
    const untyped = await loadGoogleDriveFiles({ getAccessToken: () => { throw new Error("vault password leaked"); }, fetch: stand(driveHandler()).fetch, folderId: "root1" }).catch((e: unknown) => e);
    for (const error of [other, untyped]) {
      expect(String((error as Error).message)).not.toContain("secret-host");
      expect(String((error as Error).message)).not.toContain("vault password");
    }
    expect((untyped as Error) instanceof SaasDocumentLoaderError || (untyped as Error) instanceof GoogleWorkspaceError).toBe(true);
    const { loadNotionPages } = await loaders();
    const notion = await loadNotionPages({ token: TOKEN, fetch: (async () => { throw new Error("db-host.internal down"); }) as never, pageIds: [P1] }).catch((e: unknown) => e);
    expect(notion).toBeInstanceOf(SaasDocumentLoaderError);
    expect(notion).toMatchObject({ code: "request_failed", loader: "notion" });
    expect((notion as Error).message).not.toContain("db-host");
    expect((notion as { cause?: unknown }).cause).toBeUndefined();
  });

  it("an aborted signal stops before the next request with aborted", async () => {
    const { loadGitHubFiles, SaasDocumentLoaderError } = await loaders();
    const controller = new AbortController();
    const fake = stand(githubHandler(REPO));
    // The first skip (notes.md, after the third request) fires the signal; the fourth request must not be sent.
    const error = await loadGitHubFiles({
      owner: "o", repo: "r", token: TOKEN, fetch: fake.fetch, signal: controller.signal, onSkip: () => controller.abort()
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SaasDocumentLoaderError);
    expect(error).toMatchObject({ code: "aborted", loader: "github" });
    expect(fake.calls).toHaveLength(3);
    const before = new AbortController();
    before.abort();
    const none = stand(githubHandler(REPO));
    await expect(loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: none.fetch, signal: before.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(none.calls).toHaveLength(0);
  });

  it("an out-of-range bound, a bad extension or a wrong one-of choice throws invalid_option", async () => {
    const { loadGitHubFiles, loadNotionPages, loadGoogleDriveFiles } = await loaders();
    const fetchNever = stand(() => reply({}));
    const cases: Array<() => Promise<unknown>> = [
      () => loadGitHubFiles({ owner: "o", repo: "r", fetch: fetchNever.fetch, maxFiles: 0 }),
      () => loadGitHubFiles({ owner: "o", repo: "r", fetch: fetchNever.fetch, maxFiles: 1001 }),
      () => loadGitHubFiles({ owner: "o", repo: "r", fetch: fetchNever.fetch, maxRequests: 5001 }),
      () => loadGitHubFiles({ owner: "o", repo: "r", fetch: fetchNever.fetch, extensions: ["md"] }),
      () => loadNotionPages({ token: TOKEN, fetch: fetchNever.fetch }),
      () => loadNotionPages({ token: TOKEN, fetch: fetchNever.fetch, dataSourceId: SOURCE, pageIds: [P1] }),
      () => loadGoogleDriveFiles({ accessToken: TOKEN, fetch: fetchNever.fetch })
    ];
    for (const run of cases) {
      await expect(run()).rejects.toMatchObject({ code: "invalid_option" });
    }
    expect(fetchNever.calls).toHaveLength(0);
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { loadGitHubFiles, loadMicrosoft365Files } = await loaders();
    const fake = stand(githubHandler(REPO));
    const inherited = Object.create({ owner: "o", repo: "r", token: TOKEN, maxFiles: 1 }) as Record<string, unknown>;
    inherited.fetch = fake.fetch;
    await expect(loadGitHubFiles(inherited)).rejects.toMatchObject({ code: "invalid_option" });
    expect(fake.calls).toHaveLength(0);
    const base = Object.create({ itemIds: ["i1"] }) as Record<string, unknown>;
    Object.assign(base, { accessToken: TOKEN, fetch: stand(graphHandler()).fetch });
    await expect(loadMicrosoft365Files(base)).rejects.toMatchObject({ code: "invalid_option" });
    const own: LoadedDocument[] = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: stand(githubHandler(REPO)).fetch, maxFiles: 1 });
    expect(own).toHaveLength(1);
  });

  it("a non-boolean recursive or includeProperties throws a TypeError naming the loader and the option", async () => {
    const { loadGitHubFiles, loadNotionPages, loadGoogleDriveFiles } = await loaders();
    const fetchNever = stand(() => reply({}));
    const cases: Array<[() => Promise<unknown>, string]> = [
      [() => loadGitHubFiles({ owner: "o", repo: "r", fetch: fetchNever.fetch, recursive: "yes" }), "loadGitHubFiles: recursive must be true or false."],
      [() => loadGoogleDriveFiles({ accessToken: TOKEN, fetch: fetchNever.fetch, folderId: "root1", recursive: 1 }), "loadGoogleDriveFiles: recursive must be true or false."],
      [() => loadNotionPages({ token: TOKEN, fetch: fetchNever.fetch, dataSourceId: SOURCE, includeProperties: "no" }), "loadNotionPages: includeProperties must be true or false."]
    ];
    for (const [run, message] of cases) {
      const error = await run().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(message);
    }
    expect(fetchNever.calls).toHaveLength(0);
  });

  it("a per-item 403 or 404 is skipped as unreadable and the other documents still load", async () => {
    const { loadGitHubFiles, loadGoogleDriveFiles, loadMicrosoft365Files } = await loaders();
    const { GoogleWorkspaceError } = await import("./connectors/google-workspace.js");
    const drive = driveHandler();
    const forbidden: Handler = (request) => request.url.includes("/files/sheet1/export") ? reply({ error: { message: "x" } }, 403) : drive(request);
    const driveSkips: Skip[] = [];
    const docs: LoadedDocument[] = await loadGoogleDriveFiles({
      accessToken: TOKEN, fetch: stand(forbidden).fetch, folderId: "root1", recursive: false, onSkip: (skip: Skip) => driveSkips.push(skip)
    });
    expect(docs.map((doc) => doc.metadata.fileId)).toEqual(["doc1", "txt1"]);
    expect(driveSkips).toEqual(expect.arrayContaining([{ id: "sheet1", reason: "unreadable" }]));
    const gone: Tree = { "": { dir: [["a.md", "file"], ["b.md", "file"]] }, "b.md": { file: "bee" } };
    const githubSkips: Skip[] = [];
    const files: LoadedDocument[] = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: stand(githubHandler(gone)).fetch, onSkip: (skip: Skip) => githubSkips.push(skip) });
    expect(files.map((doc) => doc.metadata.path)).toEqual(["b.md"]);
    expect(githubSkips).toEqual([{ id: "a.md", reason: "unreadable" }]);
    const graph = graphHandler();
    const missing: Handler = (request) => request.url.includes("/items/missing") ? reply({ error: { code: "itemNotFound" } }, 404) : graph(request);
    const graphSkips: Skip[] = [];
    const items: LoadedDocument[] = await loadMicrosoft365Files({
      accessToken: TOKEN, fetch: stand(missing).fetch, itemIds: ["missing", "i1"], onSkip: (skip: Skip) => graphSkips.push(skip)
    });
    expect(items.map((doc) => doc.pageContent)).toEqual(["body of i1"]);
    expect(graphSkips).toEqual([{ id: "missing", reason: "unreadable" }]);
    // A sign-in failure on an item still ends the load.
    const denied: Handler = (request) => request.url.includes("/export") ? reply({ error: { message: "x" } }, 401) : drive(request);
    await expect(loadGoogleDriveFiles({ accessToken: TOKEN, fetch: stand(denied).fetch, folderId: "root1", recursive: false })).rejects.toBeInstanceOf(GoogleWorkspaceError);
  });

  it("a signal fired during a request ends the load with SaasDocumentLoaderError aborted", async () => {
    const { loadGitHubFiles, SaasDocumentLoaderError } = await loaders();
    const controller = new AbortController();
    const repo = githubHandler(REPO);
    const firing: Handler = (request) => {
      if (!request.url.includes("/contents/README.md")) return repo(request);
      controller.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    };
    const error = await loadGitHubFiles({ owner: "o", repo: "r", token: TOKEN, fetch: stand(firing).fetch, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SaasDocumentLoaderError);
    expect(error).toMatchObject({ code: "aborted", loader: "github" });
  });

  it("loadGoogleDriveFiles downloads the connector's application text types and skips a type the connector refuses", async () => {
    const { loadGoogleDriveFiles } = await loaders();
    const types = new Map([["js1", "application/javascript"], ["ld1", "application/ld+json"], ["odd1", "text/X-Odd"]]);
    const handler: Handler = (request) => {
      const url = new URL(request.url);
      const id = /\/files\/([^/?]+)$/u.exec(url.pathname)?.[1] ?? "";
      if (url.searchParams.get("alt") === "media") return plain(`downloaded ${id}`);
      return reply(file(id, `n-${id}`, types.get(id) ?? "image/png"));
    };
    const skips: Skip[] = [];
    const docs: LoadedDocument[] = await loadGoogleDriveFiles({
      accessToken: TOKEN, fetch: stand(handler).fetch, fileIds: ["js1", "ld1", "odd1"], onSkip: (skip: Skip) => skips.push(skip)
    });
    expect(docs.map((doc) => [doc.metadata.fileId, doc.pageContent])).toEqual([["js1", "downloaded js1"], ["ld1", "downloaded ld1"]]);
    expect(skips).toEqual([{ id: "odd1", reason: "unsupported_type" }]);
  });

  it("loadGoogleDriveFiles lists a folder reached twice only once", async () => {
    const { loadGoogleDriveFiles } = await loaders();
    const drive = driveHandler();
    const cyclic: Handler = (request) => {
      const url = new URL(request.url);
      const q = url.searchParams.get("q") ?? "";
      if (url.pathname === "/drive/v3/files" && q.startsWith("'root1' in parents")) {
        return reply({ files: [file("doc1", "A", "application/vnd.google-apps.document"), file("sub1", "Sub", FOLDER)] });
      }
      if (url.pathname === "/drive/v3/files" && q.startsWith("'sub1' in parents")) {
        return reply({ files: [file("doc2", "B", "application/vnd.google-apps.document"), file("root1", "Back", FOLDER)] });
      }
      return drive(request);
    };
    const docs: LoadedDocument[] = await loadGoogleDriveFiles({ accessToken: TOKEN, fetch: stand(cyclic).fetch, folderId: "root1", maxFiles: 10 });
    expect(docs.map((doc) => doc.metadata.fileId)).toEqual(["doc1", "doc2"]);
  });

  it("loadGitHubFiles percent-encodes each segment of the source link", async () => {
    const { loadGitHubFiles } = await loaders();
    const tree: Tree = { "": { dir: [["a#b c.md", "file"]] }, "a#b c.md": { file: "hash" } };
    const docs: LoadedDocument[] = await loadGitHubFiles({ owner: "o", repo: "r", ref: "main", token: TOKEN, fetch: stand(githubHandler(tree)).fetch });
    expect(docs[0]!.metadata.path).toBe("a#b c.md");
    expect(docs[0]!.metadata.source).toBe("https://github.com/o/r/blob/main/a%23b%20c.md");
  });

  it("loadGoogleDriveFiles reports a listed file with an unsafe id through onSkip", async () => {
    const { loadGoogleDriveFiles } = await loaders();
    const drive = driveHandler();
    const handler: Handler = (request) => new URL(request.url).pathname === "/drive/v3/files"
      ? reply({ files: [file("bad id", "x.txt", "text/plain"), file("txt1", "n.txt", "text/plain")] })
      : drive(request);
    const skips: Skip[] = [];
    const docs: LoadedDocument[] = await loadGoogleDriveFiles({
      accessToken: TOKEN, fetch: stand(handler).fetch, folderId: "root1", recursive: false, onSkip: (skip: Skip) => skips.push(skip)
    });
    expect(docs.map((doc) => doc.metadata.fileId)).toEqual(["txt1"]);
    expect(skips).toEqual([{ id: "bad id", reason: "unsupported_type" }]);
  });

  it("createMicrosoft365Tools refuses a driveId made only of dots", async () => {
    const { createMicrosoft365Tools } = await import("./connectors/microsoft-365.js");
    for (const bad of [".", "..", "..."]) {
      expect(() => createMicrosoft365Tools({ accessToken: TOKEN, driveId: bad })).toThrow(TypeError);
    }
    expect(() => createMicrosoft365Tools({ accessToken: TOKEN, driveId: "b!a.b" })).not.toThrow();
  });
});
