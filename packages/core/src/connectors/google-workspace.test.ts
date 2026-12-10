import { describe, expect, it } from "vitest";
import { runAgent } from "../framework.js";
import type { JsonObject, ModelProvider, ModelResponse, ToolDefinition, ToolExecutionContext } from "../types.js";
import type { GoogleWorkspaceToolsOptions } from "./google-workspace.js";

// Loaded per test, so each test fails by name (not the whole file at import) while the module does not exist yet.
const load = () => import("./google-workspace.js");

const TOKEN = "ya29.test-token-value";

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

type Responder = (request: Recorded) => Response | Promise<Response>;

/** A fetch that records every request and answers from `responder`. */
function fakeFetch(responder: Responder): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: Recorded = {
      method: init?.method ?? "GET",
      url: String(input),
      headers,
      body: typeof init?.body === "string" ? init.body : undefined
    };
    calls.push(request);
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return responder(request);
  };
  return { fetch: fetchImpl as typeof fetch, calls };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

const context = {} as ToolExecutionContext;

async function toolsWith(responder: Responder, extra: Partial<GoogleWorkspaceToolsOptions> = {}) {
  const { createGoogleWorkspaceTools } = await load();
  const fake = fakeFetch(responder);
  const tools = createGoogleWorkspaceTools({ accessToken: TOKEN, fetch: fake.fetch, allowSend: true, ...extra });
  const byName = (name: string): ToolDefinition => {
    const found = tools.find((tool) => tool.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    return found;
  };
  return { tools, byName, calls: fake.calls };
}

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

describe("createGoogleWorkspaceTools: the tool set and its annotations", () => {
  it("returns every tool including gmail_send_draft by default, and omits it with allowSend false", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const names = createGoogleWorkspaceTools({ accessToken: TOKEN }).map((tool) => tool.name);
    expect(names).toEqual([
      "gmail_search_messages",
      "gmail_get_message",
      "gmail_create_draft",
      "gmail_send_draft",
      "drive_search_files",
      "drive_get_file",
      "drive_export_file",
      "drive_download_file",
      "drive_create_file",
      "sheets_get_values",
      "sheets_append_values",
      "sheets_update_values"
    ]);
    const withoutSend = createGoogleWorkspaceTools({ accessToken: TOKEN, allowSend: false }).map((tool) => tool.name);
    expect(withoutSend).not.toContain("gmail_send_draft");
    expect(withoutSend).toHaveLength(11);
  });

  it("annotates read tools readOnly, openWorld and low risk", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const reads = ["gmail_search_messages", "gmail_get_message", "drive_search_files", "drive_get_file", "drive_export_file", "drive_download_file", "sheets_get_values"];
    for (const tool of createGoogleWorkspaceTools({ accessToken: TOKEN }).filter((t) => reads.includes(t.name))) {
      expect(tool.annotations, tool.name).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
      expect(tool.annotations?.destructive, tool.name).toBeUndefined();
      expect(tool.annotations?.auth?.[0]?.type, tool.name).toBe("oauth2");
      expect(tool.annotations?.dataClasses?.length, tool.name).toBeGreaterThan(0);
    }
  });

  it("annotates every write and send tool destructive, openWorld and high risk, with no approval opt-out", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const writes = ["gmail_create_draft", "gmail_send_draft", "drive_create_file", "sheets_append_values", "sheets_update_values"];
    const tools = createGoogleWorkspaceTools({ accessToken: TOKEN, allowSend: true }).filter((t) => writes.includes(t.name));
    expect(tools.map((t) => t.name).sort()).toEqual([...writes].sort());
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(tool.annotations?.readOnly, tool.name).toBeUndefined();
      expect(tool.annotations?.approval, tool.name).toBeUndefined();
      expect(tool.annotations?.auth?.[0]?.scopes?.[0], tool.name).toMatch(/^https:\/\/www\.googleapis\.com\/auth\//);
    }
  });

  it("every tool has a closed object input schema", async () => {
    const { createGoogleWorkspaceTools } = await load();
    for (const tool of createGoogleWorkspaceTools({ accessToken: TOKEN, allowSend: true })) {
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("tools picks a subset, and refuses unknown names and gmail_send_draft with allowSend false", async () => {
    const { createGoogleWorkspaceTools } = await load();
    expect(createGoogleWorkspaceTools({ accessToken: TOKEN, tools: ["sheets_get_values", "gmail_get_message"] }).map((t) => t.name))
      .toEqual(["gmail_get_message", "sheets_get_values"]);
    expect(createGoogleWorkspaceTools({ accessToken: TOKEN, tools: ["gmail_send_draft"] }).map((t) => t.name)).toEqual(["gmail_send_draft"]);
    expect(() => createGoogleWorkspaceTools({ accessToken: TOKEN, allowSend: false, tools: ["gmail_send_draft"] })).toThrow(TypeError);
    expect(() => createGoogleWorkspaceTools({ accessToken: TOKEN, tools: ["nope" as never] })).toThrow(TypeError);
  });

  it("requires exactly one of accessToken and getAccessToken, and bounds the numeric options", async () => {
    const { createGoogleWorkspaceTools } = await load();
    expect(() => createGoogleWorkspaceTools({})).toThrow(TypeError);
    expect(() => createGoogleWorkspaceTools({ accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(TypeError);
    expect(() => createGoogleWorkspaceTools({ accessToken: "" })).toThrow(TypeError);
    expect(() => createGoogleWorkspaceTools({ accessToken: TOKEN, timeoutMs: 0 })).toThrow(RangeError);
    expect(() => createGoogleWorkspaceTools({ accessToken: TOKEN, maxDownloadBytes: 1.5 })).toThrow(RangeError);
    expect(() => createGoogleWorkspaceTools({ accessToken: TOKEN, maxUploadBytes: 6_000_000 })).toThrow(RangeError);
  });

  it("never takes an option from a polluted Object.prototype: an inherited token or allowSend false counts for nothing", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const proto = Object.prototype as Record<string, unknown>;
    let threw: unknown;
    let names: string[] = [];
    try {
      proto.accessToken = TOKEN;
      proto.allowSend = false;
      try {
        createGoogleWorkspaceTools({});
      } catch (error) {
        threw = error;
      }
      names = createGoogleWorkspaceTools({ getAccessToken: () => TOKEN }).map((t) => t.name);
    } finally {
      delete proto.accessToken;
      delete proto.allowSend;
    }
    expect(threw).toBeInstanceOf(TypeError);
    expect(names).toContain("gmail_send_draft");
  });
});

describe("Gmail tools: request shapes and projections", () => {
  it("gmail_search_messages lists with q and maxResults, then reads each message's metadata headers", async () => {
    const { byName, calls } = await toolsWith((request) => {
      if (request.url.includes("/messages?")) return json({ messages: [{ id: "m1", threadId: "t1" }, { id: "m2", threadId: "t2" }], nextPageToken: "next-1" });
      const id = request.url.includes("/messages/m1") ? "m1" : "m2";
      return json({
        id,
        threadId: id === "m1" ? "t1" : "t2",
        snippet: `snippet ${id}`,
        payload: { headers: [{ name: "From", value: "Alice <alice@example.com>" }, { name: "Subject", value: `Hello ${id}` }, { name: "Date", value: "Mon, 2 Nov 2026 10:00:00 +0000" }] },
        sizeEstimate: 1234
      });
    });
    const result = await byName("gmail_search_messages").execute({ query: "from:alice is:unread", maxResults: 2, pageToken: "p0" }, context);
    expect(calls).toHaveLength(3);
    const list = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe("GET");
    expect(list.origin + list.pathname).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages");
    expect(list.searchParams.get("q")).toBe("from:alice is:unread");
    expect(list.searchParams.get("maxResults")).toBe("2");
    expect(list.searchParams.get("pageToken")).toBe("p0");
    const meta = new URL(calls[1]!.url);
    expect(meta.pathname).toBe("/gmail/v1/users/me/messages/m1");
    expect(meta.searchParams.get("format")).toBe("metadata");
    expect(meta.searchParams.getAll("metadataHeaders")).toEqual(["From", "To", "Subject", "Date"]);
    expect(result).toEqual({
      messages: [
        { id: "m1", threadId: "t1", from: "Alice <alice@example.com>", subject: "Hello m1", date: "Mon, 2 Nov 2026 10:00:00 +0000", snippet: "snippet m1" },
        { id: "m2", threadId: "t2", from: "Alice <alice@example.com>", subject: "Hello m2", date: "Mon, 2 Nov 2026 10:00:00 +0000", snippet: "snippet m2" }
      ],
      nextPageToken: "next-1"
    });
  });

  it("gmail_search_messages defaults to 10 results, caps at 25, and returns an empty list when Gmail has none", async () => {
    const { byName, calls } = await toolsWith(() => json({ resultSizeEstimate: 0 }));
    expect(await byName("gmail_search_messages").execute({ query: "x" }, context)).toEqual({ messages: [] });
    expect(new URL(calls[0]!.url).searchParams.get("maxResults")).toBe("10");
    await expect(byName("gmail_search_messages").execute({ query: "x", maxResults: 26 }, context)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(1);
  });

  it("gmail_get_message returns the header subset, the text/plain body and attachment metadata", async () => {
    const { byName, calls } = await toolsWith(() => json({
      id: "m1",
      threadId: "t1",
      labelIds: ["INBOX", "UNREAD"],
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: "Alice <alice@example.com>" },
          { name: "To", value: "me@example.com" },
          { name: "Subject", value: "Plan" },
          { name: "Message-ID", value: "<abc@mail.example.com>" },
          { name: "X-Secret-Header", value: "do not show" }
        ],
        parts: [
          { mimeType: "multipart/alternative", parts: [
            { mimeType: "text/plain", body: { data: b64url("Hi,\nthe plan is ready.\n") } },
            { mimeType: "text/html", body: { data: b64url("<p>Hi</p>") } }
          ] },
          { mimeType: "application/pdf", filename: "plan.pdf", body: { attachmentId: "att1", size: 2048 } }
        ]
      }
    }));
    const result = await byName("gmail_get_message").execute({ messageId: "m1" }, context);
    expect(calls[0]!.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/m1?format=full");
    expect(result).toEqual({
      id: "m1",
      threadId: "t1",
      labelIds: ["INBOX", "UNREAD"],
      headers: { From: "Alice <alice@example.com>", To: "me@example.com", Subject: "Plan", "Message-ID": "<abc@mail.example.com>" },
      body: "Hi,\nthe plan is ready.\n",
      hasPlainText: true,
      attachments: [{ filename: "plan.pdf", mimeType: "application/pdf", size: 2048 }]
    });
  });

  it("gmail_get_message decodes a body in the charset its part names, and as UTF-8 when the label is unknown", async () => {
    const latin1 = Buffer.from([0x43, 0x61, 0x66, 0xe9]).toString("base64url"); // "Café" in ISO-8859-1
    const { byName } = await toolsWith((request) => json({ id: "m1", payload: {
      mimeType: "text/plain",
      headers: [{ name: "Content-Type", value: request.url.includes("/m1") ? "text/plain; charset=\"ISO-8859-1\"" : "text/plain; charset=x-unknown" }],
      body: { data: request.url.includes("/m1") ? latin1 : b64url("Café") }
    } }));
    expect(await byName("gmail_get_message").execute({ messageId: "m1" }, context)).toMatchObject({ body: "Café" });
    expect(await byName("gmail_get_message").execute({ messageId: "m2" }, context)).toMatchObject({ body: "Café" });
  });

  it("gmail_get_message cuts a long body at maxBodyChars and refuses an id that could change the path", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "m1", payload: { mimeType: "text/plain", body: { data: b64url("x".repeat(50)) } } }), { maxBodyChars: 10 });
    expect(await byName("gmail_get_message").execute({ messageId: "m1" }, context)).toMatchObject({ body: "x".repeat(10), truncated: true });
    await expect(byName("gmail_get_message").execute({ messageId: "../drafts" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(1);
  });

  it("gmail_create_draft posts an RFC 2822 message as raw and does not send it", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "d1", message: { id: "m9", threadId: "t1", labelIds: ["DRAFT"] } }));
    const result = await byName("gmail_create_draft").execute({
      to: ["Bob <bob@example.com>", "carol@example.com"],
      cc: ["dave@example.com"],
      subject: "Café plan",
      body: "See you at 10.",
      threadId: "t1",
      inReplyTo: "<abc@mail.example.com>"
    }, context);
    expect(result).toEqual({ draftId: "d1", messageId: "m9", threadId: "t1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/drafts");
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
    const sent = JSON.parse(calls[0]!.body!) as { message: { raw: string; threadId: string } };
    expect(sent.message.threadId).toBe("t1");
    const mime = Buffer.from(sent.message.raw, "base64url").toString("utf8");
    const [head, encodedBody] = mime.split("\r\n\r\n");
    expect(head!.split("\r\n")).toEqual([
      "To: Bob <bob@example.com>, carol@example.com",
      "Cc: dave@example.com",
      `Subject: =?UTF-8?B?${Buffer.from("Café plan").toString("base64")}?=`,
      "In-Reply-To: <abc@mail.example.com>",
      "References: <abc@mail.example.com>",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=\"UTF-8\"",
      "Content-Transfer-Encoding: base64"
    ]);
    expect(Buffer.from(encodedBody!.replace(/\r\n/g, ""), "base64").toString("utf8")).toBe("See you at 10.");
    expect(calls.some((call) => call.url.includes("/send"))).toBe(false);
  });

  it("gmail_create_draft refuses header injection in a recipient, the subject or inReplyTo before any request", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "d1" }));
    const draft = byName("gmail_create_draft");
    await expect(draft.execute({ to: ["bob@example.com\r\nBcc: eve@example.com"], subject: "s", body: "b" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(draft.execute({ to: ["bob@example.com"], subject: "s\nBcc: eve@example.com", body: "b" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(draft.execute({ to: ["bob@example.com"], subject: "s", body: "b", inReplyTo: "<a>\r\nX: y" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(draft.execute({ to: ["bob@example.com, eve@example.com"], subject: "s", body: "b" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(draft.execute({ to: [], subject: "s", body: "b" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(0);
  });

  it("gmail_send_draft posts the draft id to drafts/send", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "m9", threadId: "t1", labelIds: ["SENT"] }));
    expect(await byName("gmail_send_draft").execute({ draftId: "d1" }, context)).toEqual({ messageId: "m9", threadId: "t1", labelIds: ["SENT"] });
    expect(calls[0]).toMatchObject({ method: "POST", url: "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send", body: JSON.stringify({ id: "d1" }) });
  });
});

describe("Drive tools: request shapes and projections", () => {
  it("drive_search_files sends q, pageSize and a fields mask, and projects each file", async () => {
    const { byName, calls } = await toolsWith(() => json({
      nextPageToken: "n2",
      files: [{ id: "f1", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet", modifiedTime: "2026-11-01T00:00:00Z", webViewLink: "https://example.com/x", extra: "dropped" },
        { id: "f2", name: "notes.txt", mimeType: "text/plain", size: "42" }]
    }));
    const result = await byName("drive_search_files").execute({ query: "name contains 'budget'", maxResults: 2 }, context);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/drive/v3/files");
    expect(url.searchParams.get("q")).toBe("name contains 'budget'");
    expect(url.searchParams.get("pageSize")).toBe("2");
    expect(url.searchParams.get("fields")).toBe("nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink)");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(result).toEqual({
      files: [
        { fileId: "f1", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet", modifiedTime: "2026-11-01T00:00:00Z", webViewLink: "https://example.com/x" },
        { fileId: "f2", name: "notes.txt", mimeType: "text/plain", size: 42 }
      ],
      nextPageToken: "n2"
    });
  });

  it("drive_search_files defaults pageSize to 25 and refuses more than 100", async () => {
    const { byName, calls } = await toolsWith(() => json({ files: [] }));
    await byName("drive_search_files").execute({ query: "trashed = false" }, context);
    expect(new URL(calls[0]!.url).searchParams.get("pageSize")).toBe("25");
    await expect(byName("drive_search_files").execute({ query: "x", maxResults: 101 }, context)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("drive_get_file reads metadata with a fields mask", async () => {
    const { byName, calls } = await toolsWith(() => json({
      id: "f1", name: "Plan", mimeType: "application/vnd.google-apps.document", createdTime: "2026-10-01T00:00:00Z",
      owners: [{ displayName: "Alice", emailAddress: "alice@example.com", permissionId: "p" }], parents: ["root1"]
    }));
    const result = await byName("drive_get_file").execute({ fileId: "f1" }, context);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/drive/v3/files/f1");
    expect(url.searchParams.get("fields")).toContain("owners(displayName,emailAddress)");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(result).toEqual({
      fileId: "f1", name: "Plan", mimeType: "application/vnd.google-apps.document", createdTime: "2026-10-01T00:00:00Z",
      owners: [{ displayName: "Alice", emailAddress: "alice@example.com" }], parents: ["root1"]
    });
  });

  it("drive_export_file picks text/plain for a document and text/csv for a spreadsheet by default, and takes an explicit type as given", async () => {
    const { byName, calls } = await toolsWith((request) => {
      if (!request.url.includes("/export")) return json({ mimeType: request.url.includes("sheet1") ? "application/vnd.google-apps.spreadsheet" : "application/vnd.google-apps.document" });
      return new Response("Line one\nLine two", { headers: { "content-type": "text/plain" } });
    });
    expect(await byName("drive_export_file").execute({ fileId: "doc1" }, context)).toEqual({ fileId: "doc1", mimeType: "text/plain", text: "Line one\nLine two" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://www.googleapis.com/drive/v3/files/doc1?fields=mimeType&supportsAllDrives=true",
      "https://www.googleapis.com/drive/v3/files/doc1/export?mimeType=text%2Fplain"
    ]);
    expect(await byName("drive_export_file").execute({ fileId: "sheet1" }, context)).toMatchObject({ mimeType: "text/csv" });
    expect(new URL(calls[3]!.url).searchParams.get("mimeType")).toBe("text/csv");
    await byName("drive_export_file").execute({ fileId: "doc1", mimeType: "text/markdown" }, context);
    expect(calls).toHaveLength(5);
    expect(calls[4]!.url).toBe("https://www.googleapis.com/drive/v3/files/doc1/export?mimeType=text%2Fmarkdown");
    await expect(byName("drive_export_file").execute({ fileId: "doc1", mimeType: "application/pdf" }, context)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("drive_export_file stops reading at maxDownloadBytes and marks the text truncated", async () => {
    const { byName } = await toolsWith(() => new Response("abcdefghijklmnopqrstuvwxyz"), { maxDownloadBytes: 5 });
    expect(await byName("drive_export_file").execute({ fileId: "doc1", mimeType: "text/plain" }, context)).toEqual({ fileId: "doc1", mimeType: "text/plain", text: "abcde", truncated: true });
  });

  it("drive_download_file checks the type, then downloads alt=media up to the cap", async () => {
    const { byName, calls } = await toolsWith((request) => request.url.includes("alt=media")
      ? new Response("{\"a\":1}")
      : json({ id: "f2", name: "data.json", mimeType: "application/json", size: "7" }));
    expect(await byName("drive_download_file").execute({ fileId: "f2" }, context)).toEqual({ fileId: "f2", name: "data.json", mimeType: "application/json", text: "{\"a\":1}" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://www.googleapis.com/drive/v3/files/f2?fields=id%2Cname%2CmimeType%2Csize&supportsAllDrives=true",
      "https://www.googleapis.com/drive/v3/files/f2?alt=media&supportsAllDrives=true"
    ]);
  });

  it("drive_download_file refuses Google-native and binary files without downloading them", async () => {
    for (const mimeType of ["application/vnd.google-apps.document", "image/png", "application/pdf"]) {
      const { byName, calls } = await toolsWith(() => json({ id: "f3", name: "x", mimeType }));
      await expect(byName("drive_download_file").execute({ fileId: "f3" }, context), mimeType).rejects.toMatchObject({ code: "unsupported_type", service: "drive" });
      expect(calls.some((call) => call.url.includes("alt=media")), mimeType).toBe(false);
    }
  });

  it("drive_create_file uploads multipart metadata and base64 content, and refuses content over maxUploadBytes", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "new1", name: "notes.md", mimeType: "text/markdown", webViewLink: "https://example.com/file/d/new1" }), { maxUploadBytes: 64 });
    const result = await byName("drive_create_file").execute({ name: "notes.md", content: "# Notes\n", mimeType: "text/markdown", parentId: "folder1" }, context);
    expect(result).toEqual({ fileId: "new1", name: "notes.md", mimeType: "text/markdown", webViewLink: "https://example.com/file/d/new1" });
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/upload/drive/v3/files");
    expect(url.searchParams.get("uploadType")).toBe("multipart");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    const boundary = /^multipart\/related; boundary=(.+)$/.exec(call.headers["content-type"]!)?.[1];
    expect(boundary).toBeDefined();
    const parts = call.body!.split(`--${boundary}`);
    expect(parts[1]).toContain(JSON.stringify({ name: "notes.md", mimeType: "text/markdown", parents: ["folder1"] }));
    expect(parts[2]).toContain("Content-Type: text/markdown; charset=UTF-8");
    expect(parts[2]).toContain(Buffer.from("# Notes\n").toString("base64"));
    expect(parts[3]).toBe("--\r\n");
    await expect(byName("drive_create_file").execute({ name: "big.txt", content: "x".repeat(65) }, context)).rejects.toMatchObject({ code: "upload_too_large" });
    expect(calls).toHaveLength(1);
  });
});

describe("Sheets tools: request shapes and projections", () => {
  it("sheets_get_values reads the encoded A1 range as formatted rows", async () => {
    const { byName, calls } = await toolsWith(() => json({ range: "Sheet1!A1:B2", majorDimension: "ROWS", values: [["Name", "Total"], ["Ann", "12"]] }));
    const result = await byName("sheets_get_values").execute({ spreadsheetId: "s1", range: "Sheet1!A1:B2" }, context);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/v4/spreadsheets/s1/values/Sheet1!A1%3AB2");
    expect(calls[0]!.url.startsWith("https://sheets.googleapis.com/v4/spreadsheets/s1/values/Sheet1!A1%3AB2?")).toBe(true);
    expect(url.searchParams.get("valueRenderOption")).toBe("FORMATTED_VALUE");
    expect(result).toEqual({ range: "Sheet1!A1:B2", values: [["Name", "Total"], ["Ann", "12"]] });
  });

  it("refuses a range made only of dots, which would move the request off /values/", async () => {
    const { byName, calls } = await toolsWith(() => json({ values: [] }));
    for (const range of [".", "..", "..."]) {
      await expect(byName("sheets_get_values").execute({ spreadsheetId: "s1", range }, context), range).rejects.toMatchObject({ code: "invalid_input" });
      await expect(byName("sheets_update_values").execute({ spreadsheetId: "s1", range, values: [["x"]] }, context), range).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(calls).toHaveLength(0);
  });

  it("sheets_get_values stops at maxCells and marks the rows truncated", async () => {
    const { byName } = await toolsWith(() => json({ range: "A1:B3", values: [["a", "b"], ["c", "d"], ["e", "f"]] }), { maxCells: 4 });
    expect(await byName("sheets_get_values").execute({ spreadsheetId: "s1", range: "A1:B3" }, context)).toEqual({ range: "A1:B3", values: [["a", "b"], ["c", "d"]], truncated: true });
  });

  it("sheets_append_values posts RAW rows to :append with INSERT_ROWS", async () => {
    const { byName, calls } = await toolsWith(() => json({ spreadsheetId: "s1", updates: { updatedRange: "Sheet1!A3:B3", updatedRows: 1, updatedColumns: 2, updatedCells: 2 } }));
    const result = await byName("sheets_append_values").execute({ spreadsheetId: "s1", range: "Sheet1!A1", values: [["Bo", 7]] }, context);
    expect(result).toEqual({ updatedRange: "Sheet1!A3:B3", updatedRows: 1, updatedCells: 2 });
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.startsWith("https://sheets.googleapis.com/v4/spreadsheets/s1/values/Sheet1!A1:append?")).toBe(true);
    expect(url.searchParams.get("valueInputOption")).toBe("RAW");
    expect(url.searchParams.get("insertDataOption")).toBe("INSERT_ROWS");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ range: "Sheet1!A1", majorDimension: "ROWS", values: [["Bo", 7]] });
  });

  it("sheets_update_values puts rows with the chosen valueInputOption, and refuses non-scalar cells", async () => {
    const { byName, calls } = await toolsWith(() => json({ updatedRange: "Sheet1!A1:B1", updatedRows: 1, updatedColumns: 2, updatedCells: 2 }));
    const result = await byName("sheets_update_values").execute({ spreadsheetId: "s1", range: "Sheet1!A1:B1", values: [["=1+1", true]], valueInputOption: "USER_ENTERED" }, context);
    expect(result).toEqual({ updatedRange: "Sheet1!A1:B1", updatedRows: 1, updatedColumns: 2, updatedCells: 2 });
    expect(calls[0]!.method).toBe("PUT");
    expect(new URL(calls[0]!.url).searchParams.get("valueInputOption")).toBe("USER_ENTERED");
    await expect(byName("sheets_update_values").execute({ spreadsheetId: "s1", range: "A1", values: [[{ a: 1 }]] } as unknown as JsonObject, context)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(1);
  });
});

describe("credentials, errors, timeouts and cancellation", () => {
  it("sends the token only as a Bearer authorization header, never in the URL or body", async () => {
    const { byName, calls } = await toolsWith((request) => request.url.includes("/drafts") ? json({ id: "d1", message: { id: "m1" } }) : json({ files: [] }));
    await byName("drive_search_files").execute({ query: "x" }, context);
    await byName("gmail_create_draft").execute({ to: ["bob@example.com"], subject: "s", body: "b" }, context);
    for (const call of calls) {
      expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.url).not.toContain(TOKEN);
      expect(call.body ?? "").not.toContain(TOKEN);
    }
  });

  it("calls getAccessToken before every request with the call's signal", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const signals: AbortSignal[] = [];
    let n = 0;
    const fake = fakeFetch(() => json({ messages: [{ id: "m1" }] }));
    const tools = createGoogleWorkspaceTools({
      getAccessToken: (signal) => {
        signals.push(signal);
        n += 1;
        return `token-${n}`;
      },
      fetch: fake.fetch
    });
    await tools.find((t) => t.name === "gmail_search_messages")!.execute({ query: "x" }, context);
    expect(fake.calls.map((call) => call.headers.authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it("an HTTP error is a payload-free GoogleWorkspaceError with the status and Google's code", async () => {
    const { GoogleWorkspaceError } = await load();
    const { byName } = await toolsWith(() => json({ error: { code: 403, message: `Request had insufficient scopes for ${TOKEN} private-subject`, status: "PERMISSION_DENIED" } }, 403));
    const error = await byName("gmail_get_message").execute({ messageId: "m1" }, context).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GoogleWorkspaceError);
    expect(error).toMatchObject({ service: "gmail", status: 403, code: "PERMISSION_DENIED", message: "Google gmail request failed: HTTP 403 (PERMISSION_DENIED)." });
    const everything = JSON.stringify({ ...(error as object), message: (error as Error).message, stack: (error as Error).stack });
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("private-subject");
    expect((error as Error).cause).toBeUndefined();
  });

  it("falls back to errors[0].reason, then to http_error, and never takes a code that is not an identifier", async () => {
    const reason = await toolsWith(() => json({ error: { errors: [{ reason: "notFound", message: "File not found: secret.txt" }], code: 404 } }, 404));
    await expect(reason.byName("drive_get_file").execute({ fileId: "f1" }, context)).rejects.toMatchObject({ status: 404, code: "notFound" });
    const odd = await toolsWith(() => json({ error: { status: "bad code with spaces <script>" } }, 500));
    await expect(odd.byName("drive_get_file").execute({ fileId: "f1" }, context)).rejects.toMatchObject({ status: 500, code: "http_error" });
    const html = await toolsWith(() => new Response("<html>oops</html>", { status: 502 }));
    await expect(html.byName("sheets_get_values").execute({ spreadsheetId: "s1", range: "A1" }, context)).rejects.toMatchObject({ service: "sheets", status: 502, code: "http_error" });
  });

  it("a network failure or a throwing getAccessToken fails without passing its message on", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const network = createGoogleWorkspaceTools({ accessToken: TOKEN, fetch: (async () => { throw new TypeError(`connect failed for ${TOKEN}`); }) as typeof fetch });
    const error = await network.find((t) => t.name === "drive_get_file")!.execute({ fileId: "f1" }, context).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 0, code: "network" });
    expect(String((error as Error).message)).not.toContain(TOKEN);
    const tokenless = createGoogleWorkspaceTools({ getAccessToken: () => { throw new Error("refresh token rt-123 expired"); }, fetch: fakeFetch(() => json({})).fetch });
    const tokenError = await tokenless.find((t) => t.name === "drive_get_file")!.execute({ fileId: "f1" }, context).catch((caught: unknown) => caught);
    expect(tokenError).toMatchObject({ code: "token_unavailable" });
    expect(String((tokenError as Error).message)).not.toContain("rt-123");
  });

  it("times out a call that does not answer within timeoutMs", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const hanging = ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as typeof fetch;
    const tools = createGoogleWorkspaceTools({ accessToken: TOKEN, fetch: hanging, timeoutMs: 20 });
    await expect(tools.find((t) => t.name === "drive_get_file")!.execute({ fileId: "f1" }, context)).rejects.toMatchObject({ code: "timeout", status: 0 });
  });

  it("times out even when getAccessToken, the injected fetch or the body stream ignores the signal", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const never = () => new Promise<never>(() => undefined);
    const stuckToken = createGoogleWorkspaceTools({ getAccessToken: never, fetch: fakeFetch(() => json({})).fetch, timeoutMs: 20 });
    await expect(stuckToken.find((t) => t.name === "drive_get_file")!.execute({ fileId: "f1" }, context)).rejects.toMatchObject({ code: "timeout" });
    const stuckFetch = createGoogleWorkspaceTools({ accessToken: TOKEN, fetch: never as unknown as typeof fetch, timeoutMs: 20 });
    await expect(stuckFetch.find((t) => t.name === "drive_get_file")!.execute({ fileId: "f1" }, context)).rejects.toMatchObject({ code: "timeout" });
    const stalled = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{\"id\":")); } });
    const stuckBody = createGoogleWorkspaceTools({ accessToken: TOKEN, fetch: fakeFetch(() => new Response(stalled)).fetch, timeoutMs: 20 });
    await expect(stuckBody.find((t) => t.name === "drive_get_file")!.execute({ fileId: "f1" }, context)).rejects.toMatchObject({ code: "timeout" });
  });

  it("stops when the run's signal aborts, and does not start a call on an aborted signal", async () => {
    const { createGoogleWorkspaceTools } = await load();
    const controller = new AbortController();
    const seen: string[] = [];
    const hanging = ((input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      seen.push(String(input));
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      controller.abort();
    })) as typeof fetch;
    const tool = createGoogleWorkspaceTools({ accessToken: TOKEN, fetch: hanging }).find((t) => t.name === "drive_get_file")!;
    const signalled = { signal: controller.signal } as ToolExecutionContext;
    await expect(tool.execute({ fileId: "f1" }, signalled)).rejects.toMatchObject({ code: "aborted" });
    await expect(tool.execute({ fileId: "f2" }, signalled)).rejects.toMatchObject({ code: "aborted" });
    expect(seen).toHaveLength(1);
  });

  it("refuses a JSON response over the size cap or of the wrong shape", async () => {
    const big = await toolsWith(() => new Response(`{"files":[${"{\"id\":\"f\"},".repeat(400_000)}{}]}`));
    await expect(big.byName("drive_search_files").execute({ query: "x" }, context)).rejects.toMatchObject({ code: "response_too_large" });
    const notJson = await toolsWith(() => new Response("not json"));
    await expect(notJson.byName("drive_search_files").execute({ query: "x" }, context)).rejects.toMatchObject({ code: "invalid_response" });
    const wrongShape = await toolsWith(() => json({ files: "nope" }));
    await expect(wrongShape.byName("drive_search_files").execute({ query: "x" }, context)).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("repairs: null cells, oversized ranges, deleted messages, aborted error bodies, forwarded parts and charsets", () => {
  it("sheets_update_values sends an empty string for a null cell, which clears it (Sheets skips null cells)", async () => {
    const { byName, calls } = await toolsWith(() => json({ updatedRange: "Sheet1!A1:B1", updatedRows: 1, updatedColumns: 2, updatedCells: 2 }));
    await byName("sheets_update_values").execute({ spreadsheetId: "s1", range: "Sheet1!A1:B1", values: [["new", null]] }, context);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ range: "Sheet1!A1:B1", majorDimension: "ROWS", values: [["new", ""]] });
    expect(byName("sheets_update_values").description).toMatch(/null.*clears/i);
  });

  it("sheets_get_values returns the first complete rows of a response over the JSON cap, marked truncated, instead of failing", async () => {
    const row = `[${Array.from({ length: 5 }, (_, column) => `"cell-value-${column}"`).join(",")}]`;
    const body = `{"range":"Sheet1!A1:E60000","majorDimension":"ROWS","values":[${Array.from({ length: 60_000 }, () => row).join(",")}]}`;
    expect(body.length).toBeGreaterThan(4_000_000);
    const { byName } = await toolsWith(() => new Response(body, { headers: { "content-type": "application/json" } }), { maxCells: 100_000 });
    const result = await byName("sheets_get_values").execute({ spreadsheetId: "s1", range: "Sheet1" }, context) as { range: string; values: string[][]; truncated?: boolean };
    expect(result.truncated).toBe(true);
    expect(result.range).toBe("Sheet1!A1:E60000");
    expect(result.values.length).toBeGreaterThan(1000);
    expect(result.values.length).toBeLessThan(60_000);
    for (const values of result.values) expect(values).toEqual(["cell-value-0", "cell-value-1", "cell-value-2", "cell-value-3", "cell-value-4"]);
  });

  it("gmail_search_messages skips a message deleted between the list and its metadata read", async () => {
    const { byName } = await toolsWith((request) => {
      if (request.url.includes("/messages?")) return json({ messages: [{ id: "gone", threadId: "t0" }, { id: "m2", threadId: "t2" }] });
      if (request.url.includes("/messages/gone")) return json({ error: { code: 404, status: "NOT_FOUND" } }, 404);
      return json({ id: "m2", threadId: "t2", snippet: "still here", payload: { headers: [{ name: "Subject", value: "Kept" }] } });
    });
    const result = await byName("gmail_search_messages").execute({ query: "x" }, context);
    expect(result).toEqual({ messages: [{ id: "m2", threadId: "t2", subject: "Kept", snippet: "still here" }] });
  });

  it("reports timeout, not http_error, when the deadline passes while an error body is read", async () => {
    const stalled = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{\"error\":")); } });
    const { byName } = await toolsWith(() => new Response(stalled, { status: 500 }), { timeoutMs: 20 });
    await expect(byName("drive_get_file").execute({ fileId: "f1" }, context)).rejects.toMatchObject({ code: "timeout" });
  });

  it("gmail_get_message does not take a forwarded message's or an attachment's text as the body", async () => {
    const { byName } = await toolsWith(() => json({ id: "m1", payload: { mimeType: "multipart/mixed", parts: [
      { mimeType: "message/rfc822", filename: "", body: { size: 40 }, parts: [{ mimeType: "text/plain", body: { data: b64url("forwarded text") } }] },
      { mimeType: "application/octet-stream", filename: "notes.txt", body: { size: 9 }, parts: [{ mimeType: "text/plain", body: { data: b64url("attached text") } }] },
      { mimeType: "text/plain", body: { data: b64url("outer body") } }
    ] } }));
    const result = await byName("gmail_get_message").execute({ messageId: "m1" }, context) as { body: string; attachments: unknown[] };
    expect(result.body).toBe("outer body");
    expect(result.attachments).toEqual([
      { filename: "", mimeType: "message/rfc822", size: 40 },
      { filename: "notes.txt", mimeType: "application/octet-stream", size: 9 }
    ]);
  });

  it("drive_download_file and drive_export_file decode the text in the charset the response names", async () => {
    const latin1 = new Uint8Array([0x43, 0x61, 0x66, 0xe9]); // "Café" in ISO-8859-1
    const { byName } = await toolsWith((request) => {
      if (request.url.includes("alt=media") || request.url.includes("/export")) {
        return new Response(latin1, { headers: { "content-type": "text/plain; charset=ISO-8859-1" } });
      }
      return json({ id: "f1", name: "a.txt", mimeType: "text/plain" });
    });
    expect(await byName("drive_download_file").execute({ fileId: "f1" }, context)).toMatchObject({ text: "Café" });
    expect(await byName("drive_export_file").execute({ fileId: "f1", mimeType: "text/plain" }, context)).toMatchObject({ text: "Café" });
  });

  it("tool descriptions say what Google limits: the export size, the send review and the search corpus", async () => {
    const { byName } = await toolsWith(() => json({}));
    expect(byName("drive_export_file").description).toMatch(/10 MB/);
    expect(byName("gmail_send_draft").description).toMatch(/only the draft id/i);
    expect(byName("drive_search_files").description).toMatch(/corpus/i);
  });
});

describe("approval through the real runtime", () => {
  function callsOnce(name: string, args: JsonObject): ModelProvider {
    let turn = 0;
    return {
      id: "scripted",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
      }
    };
  }
  const agent = (tools: ToolDefinition[]) => ({ name: "Workspace", instructions: "Use the tools.", model: "scripted", tools });
  const draftArgs = { to: ["bob@example.com"], subject: "Hi", body: "Hello" };

  it("refuses a write tool when no approveTool handler is configured, and never calls Google", async () => {
    const { tools, calls } = await toolsWith(() => json({ id: "d1", message: { id: "m1" } }));
    const out = await runAgent(agent(tools), "Draft a note to Bob.", { providers: [callsOnce("gmail_create_draft", draftArgs)] });
    expect(out.toolResults[0]).toMatchObject({ ok: false });
    expect(JSON.stringify(out.toolResults[0])).toContain("no approval handler is configured");
    expect(calls).toHaveLength(0);
  });

  it("asks the approveTool handler before a write, runs it on approval and refuses it on denial", async () => {
    const asked: string[] = [];
    const approved = await toolsWith(() => json({ id: "d1", message: { id: "m1" } }));
    const yes = await runAgent(agent(approved.tools), "Draft a note to Bob.", {
      providers: [callsOnce("gmail_create_draft", draftArgs)],
      approveTool: (request) => {
        asked.push(`${request.toolName}:${request.risk}`);
        return { approved: true };
      }
    });
    expect(asked).toEqual(["gmail_create_draft:high"]);
    expect(yes.toolResults[0]).toMatchObject({ ok: true, content: { draftId: "d1", messageId: "m1" } });
    expect(approved.calls).toHaveLength(1);

    const denied = await toolsWith(() => json({ id: "d1" }));
    const no = await runAgent(agent(denied.tools), "Send the draft.", {
      providers: [callsOnce("gmail_send_draft", { draftId: "d1" })],
      approveTool: () => ({ approved: false, reason: "not now" })
    });
    expect(no.toolResults[0]).toMatchObject({ ok: false });
    expect(denied.calls).toHaveLength(0);
  });

  it("runs a read tool without asking for approval", async () => {
    const asked: string[] = [];
    const { tools, calls } = await toolsWith(() => json({ files: [{ id: "f1", name: "Plan" }] }));
    const out = await runAgent(agent(tools), "Find the plan.", {
      providers: [callsOnce("drive_search_files", { query: "name contains 'plan'" })],
      approveTool: (request) => {
        asked.push(request.toolName);
        return { approved: false };
      }
    });
    expect(asked).toEqual([]);
    expect(out.toolResults[0]).toMatchObject({ ok: true, content: { files: [{ fileId: "f1", name: "Plan" }] } });
    expect(calls).toHaveLength(1);
  });
});

describe("createGoogleWorkspaceTools: switches take booleans only", () => {
  it("refuses a non-boolean allowSend such as \"false\" or \"off\", so a string cannot leave sending on", async () => {
    const { createGoogleWorkspaceTools } = await load();
    for (const value of ["false", "off", "FALSE", " 0", 0, null]) {
      expect(() => createGoogleWorkspaceTools({ accessToken: TOKEN, allowSend: value as never }), String(value)).toThrow(TypeError);
    }
  });
});
