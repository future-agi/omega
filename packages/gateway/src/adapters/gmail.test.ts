import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGmailAdapter, decodeGmailPush, type GmailInboundMessage } from "./gmail.js";

const NOW = 1_700_000_000_000;
const ADDRESS = "agent@example.test", AUDIENCE = "https://deployment.example/channels/gmail/greet";
const SERVICE_ACCOUNT = "push@fixture.iam.gserviceaccount.com";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture-key", alg: "RS256", use: "sig" };
const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
function bearer(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = privateKey) {
  const input = `${b64({ alg: "RS256", kid: "fixture-key", ...header })}.${b64({ iss: "https://accounts.google.com", aud: AUDIENCE,
    email: SERVICE_ACCOUNT, email_verified: true, exp: NOW / 1000 + 3600, iat: NOW / 1000, ...claims })}`;
  return `Bearer ${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
}
function message(id: string, from = "Ada <ada@example.test>", extra: Record<string, unknown> = {}) {
  return { id, threadId: "gmail-thread", labelIds: ["INBOX"], payload: { mimeType: "text/plain", body: { data: b64("Hello, café 世界") },
    headers: [{ name: "From", value: from }, { name: "Subject", value: "A question" },
      { name: "Message-ID", value: `<${id}@example.test>` }, { name: "References", value: "<root@example.test>" }] }, ...extra };
}
function fixture() {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const clientId = randomBytes(24).toString("hex"), clientSecret = randomBytes(24).toString("hex"), refreshToken = randomBytes(24).toString("hex");
  const accessToken = randomBytes(24).toString("hex"), held: string[] = [];
  const messages: Record<string, ReturnType<typeof message>> = { m1: message("m1") };
  const state = { now: NOW, jwksStatus: 200, tokenStatus: 200, gmailStatus: 200,
    pages: [{ historyId: "102", history: [{ messagesAdded: [{ message: { id: "m1" } }] }] }] as Array<Record<string, unknown>> };
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); calls.push({ url, ...(init === undefined ? {} : { init }) });
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] }, { status: state.jwksStatus, headers: { "cache-control": "public, max-age=3600" } });
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json(state.tokenStatus === 200
      ? { access_token: accessToken, expires_in: 3600, token_type: "Bearer" } : { error: `private:${refreshToken}` }, { status: state.tokenStatus });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${accessToken}`);
    if (state.gmailStatus !== 200) return Response.json({ error: `private:${clientSecret}` }, { status: state.gmailStatus });
    if (url.pathname.endsWith("/history")) return Response.json(state.pages[Number(url.searchParams.get("pageToken") ?? 0)]);
    if (url.pathname.endsWith("/messages/send")) return Response.json({ id: "sent-1", threadId: "gmail-thread" });
    const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
    if (messages[id]) return Response.json(messages[id]);
    throw new Error("Unexpected fixture URL");
  };
  const adapter = createGmailAdapter({ address: ADDRESS, pushAudience: AUDIENCE, pushServiceAccount: SERVICE_ACCOUNT,
    clientId, clientSecret, refreshToken, fetch: transport, now: () => state.now, onAccessToken: value => held.push(value) });
  return { adapter, calls, state, messages, clientId, clientSecret, refreshToken, accessToken, held,
    gmailCalls: () => calls.filter(call => call.url.hostname === "gmail.googleapis.com"),
    tokenCalls: () => calls.filter(call => call.url.hostname === "oauth2.googleapis.com"),
    keyCalls: () => calls.filter(call => call.url.pathname === "/oauth2/v3/certs") };
}
const inbound = (): GmailInboundMessage => ({ id: "m1", threadId: "gmail-thread", from: "ada@example.test", subject: "A question",
  messageId: "<m1@example.test>", references: "<root@example.test>", text: "Hello" });

describe("Gmail Pub/Sub OIDC", () => {
  it.each(["accounts.google.com", "https://accounts.google.com"])("accepts RS256 push tokens from %s and caches Google JWKS", async iss => {
    const f = fixture();
    expect(await f.adapter.verifyPush(bearer({ iss }))).toBe(true);
    expect(await f.adapter.verifyPush(bearer({ iss }))).toBe(true);
    expect(f.keyCalls()).toHaveLength(1); expect(f.gmailCalls()).toEqual([]); expect(f.tokenCalls()).toEqual([]);
    f.state.now += 3_601_000;
    expect(await f.adapter.verifyPush(bearer({ iss, exp: f.state.now / 1000 + 3600 }))).toBe(true);
    expect(f.keyCalls()).toHaveLength(2);
  });

  it.each([
    ["audience", { aud: "https://other.example" }], ["issuer", { iss: "https://issuer.example" }],
    ["service account", { email: "other@fixture.iam.gserviceaccount.com" }], ["unverified email", { email_verified: false }],
    ["string verified email", { email_verified: "true" }], ["expired", { exp: NOW / 1000 - 301 }],
    ["missing expiry", { exp: undefined }], ["future issue time", { iat: NOW / 1000 + 301 }]
  ])("refuses a wrong %s before Gmail or OAuth calls", async (_name, claims) => {
    const f = fixture(); expect(await f.adapter.verifyPush(bearer(claims as Record<string, unknown>))).toBe(false);
    expect(f.gmailCalls()).toEqual([]); expect(f.tokenCalls()).toEqual([]);
  });

  it("refuses missing malformed bad-signature unknown-key and non-RS256 tokens", async () => {
    const f = fixture();
    for (const value of [undefined, "Bearer malformed", "Basic ignored", bearer({}, {}, otherKey), bearer({}, { kid: "unknown" }), bearer({}, { alg: "HS256" })]) {
      expect(await f.adapter.verifyPush(value)).toBe(false);
    }
    expect(f.gmailCalls()).toEqual([]); expect(f.tokenCalls()).toEqual([]);
  });

  it("permits only the configured five minute expiry skew and fails closed on JWKS errors", async () => {
    const f = fixture();
    expect(await f.adapter.verifyPush(bearer({ exp: NOW / 1000 - 299 }))).toBe(true);
    const failed = fixture(); failed.state.jwksStatus = 503;
    expect(await failed.adapter.verifyPush(bearer())).toBe(false);
    expect(failed.gmailCalls()).toEqual([]);
  });
});

describe("Gmail push and message transport", () => {
  it("decodes the base64 Pub/Sub data and preserves transport identity", () => {
    const raw = JSON.stringify({ message: { data: Buffer.from(JSON.stringify({ emailAddress: ADDRESS, historyId: "12345" })).toString("base64"), messageId: "push-1" } });
    expect(decodeGmailPush(raw)).toEqual({ emailAddress: ADDRESS, historyId: "12345", messageId: "push-1" });
    for (const invalid of ["{", "null", JSON.stringify({ message: { data: "!", messageId: "push-1" } }),
      JSON.stringify({ message: { data: b64({ emailAddress: ADDRESS, historyId: 12 }), messageId: "push-1" } }),
      JSON.stringify({ message: { data: b64({ emailAddress: ADDRESS, historyId: "12" }) } })]) expect(decodeGmailPush(invalid)).toBeUndefined();
  });

  it("pages history from the stored cursor and gets full new inbound messages only", async () => {
    const f = fixture();
    f.messages.self = message("self", "Agent <AGENT@example.test>");
    f.messages.sent = message("sent", "ada@example.test", { labelIds: ["SENT", "INBOX"] });
    f.messages.draft = message("draft", "ada@example.test", { labelIds: ["DRAFT"] });
    f.state.pages = [
      { historyId: "110", nextPageToken: "1", history: [{ messages: [{ id: "not-an-addition" }], messagesAdded: ["m1", "self", "sent"].map(id => ({ message: { id } })) }] },
      { historyId: "110", history: [{ messagesAdded: ["draft", "m1"].map(id => ({ message: { id } })) }] }
    ];
    const result = await f.adapter.readHistory("100");
    expect(result.historyId).toBe("110"); expect(result.messages).toEqual([{ ...inbound(), text: "Hello, café 世界" }]);
    const history = f.gmailCalls().filter(call => call.url.pathname.endsWith("/history"));
    expect(history).toHaveLength(2);
    for (const call of history) {
      expect(call.url.searchParams.get("startHistoryId")).toBe("100");
      expect(call.url.searchParams.getAll("historyTypes")).toEqual(["messageAdded"]);
    }
    const gets = f.gmailCalls().filter(call => /\/messages\//.test(call.url.pathname));
    expect(gets).toHaveLength(4); expect(gets.every(call => call.url.searchParams.get("format") === "full")).toBe(true);
  });

  it("prefers nested plain text to HTML and ignores text attachments", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/mixed", headers, parts: [
      { mimeType: "text/plain", filename: "notes.txt", body: { data: b64("attachment, not input") } },
      { mimeType: "multipart/alternative", parts: [ { mimeType: "text/html", body: { data: b64("<b>HTML</b>") } },
        { mimeType: "text/plain", body: { data: b64("Plain UTF-8: café 世界") } } ] }
    ] } });
    expect((await f.adapter.readHistory("100")).messages[0]?.text).toBe("Plain UTF-8: café 世界");
  });

  it.each(["multipart/mixed", "multipart/related", "multipart/report"])("keeps every inline plain section in order for %s", async mimeType => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType, headers, parts: [
      { mimeType: "text/plain", body: { data: b64("Please update my order") } },
      { mimeType: "text/plain", body: { data: b64("Use the new shipping address below...") } }
    ] } });
    const result = await f.adapter.readHistory("100");
    expect(result.historyId).toBe("102");
    expect(result.messages.map(item => item.text)).toEqual(["Please update my order\nUse the new shipping address below..."]);
  });

  it("keeps a nested alternative's plain representation and the next mixed section", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/mixed", headers, parts: [
      { mimeType: "multipart/alternative", parts: [
        { mimeType: "text/html", body: { data: b64("<p>HTML representation, not additional input</p>") } },
        { mimeType: "text/plain", body: { data: b64("Please update my order") } }
      ] },
      { mimeType: "text/plain", body: { data: b64("Use the new shipping address below...") } }
    ] } });
    expect((await f.adapter.readHistory("100")).messages.map(item => item.text))
      .toEqual(["Please update my order\nUse the new shipping address below..."]);
  });

  it.each([
    { filename: "notes.txt" },
    { headers: [{ name: "Content-Disposition", value: 'attachment; filename="notes.txt"' }] },
    { headers: [{ name: "Content-Disposition", value: "attachment ; size=20" }] },
    { headers: [{ name: "Content-Disposition", value: "  ATTACHMENT\t;size=20" }] }
  ])("excludes an attachment while keeping both mixed inline sections (%j)", async attachment => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/mixed", headers, parts: [
      { mimeType: "text/plain", body: { data: b64("Attachment, not input") }, ...attachment },
      { mimeType: "text/plain", body: { data: b64("First inline section") } },
      { mimeType: "text/plain", body: { data: b64("Second inline section") } }
    ] } });
    expect((await f.adapter.readHistory("100")).messages.map(item => item.text)).toEqual(["First inline section\nSecond inline section"]);
  });

  it("keeps inline HTML and plain mixed sections instead of treating them as alternatives", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/mixed", headers, parts: [
      { mimeType: "text/html", body: { data: b64("<script>hidden</script><p>HTML &amp; details</p>") } },
      { mimeType: "text/plain", body: { data: b64("Plain follow-up") } }
    ] } });
    expect((await f.adapter.readHistory("100")).messages.map(item => item.text)).toEqual(["HTML & details\nPlain follow-up"]);
  });

  it("skips undecodable mixed parts individually without losing usable sections or the cursor", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    const invalid = Buffer.from([0xff]).toString("base64url");
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/mixed", headers, parts: [
      { mimeType: "text/plain", body: { data: b64("First usable section") } },
      { mimeType: "text/plain", body: { data: invalid } },
      { mimeType: "text/html", body: { data: invalid } },
      { mimeType: "text/plain", body: { data: b64("Last usable section") } }
    ] } });
    const result = await f.adapter.readHistory("100");
    expect(result.historyId).toBe("102");
    expect(result.messages.map(item => item.text)).toEqual(["First usable section\nLast usable section"]);
  });

  it.each(["plain-first", "html-first"])("delivers UTF-8 plain text despite an undecodable windows-1252 HTML alternative (%s)", async order => {
    const f = fixture(), headers = message("m1").payload.headers;
    const plain = { mimeType: "text/plain", body: { data: b64("Plain UTF-8: café 世界") } };
    const html = { mimeType: "text/html", headers: [{ name: "Content-Type", value: "text/html; charset=windows-1252" }],
      body: { data: Buffer.from("<p>café</p>", "latin1").toString("base64url") } };
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/alternative", headers,
      parts: order === "plain-first" ? [plain, html] : [html, plain] } });
    const result = await f.adapter.readHistory("100");
    expect(result.historyId).toBe("102"); expect(result.messages.map(item => item.text)).toEqual(["Plain UTF-8: café 世界"]);
  });

  it("uses the first decodable plain alternative without combining later alternatives", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/alternative", headers, parts: [
      { mimeType: "text/plain", body: { data: Buffer.from([0xff]).toString("base64url") } },
      { mimeType: "text/plain", body: { data: b64("First usable plain text") } },
      { mimeType: "text/plain", body: { data: b64("Later alternative, not additional input") } },
      { mimeType: "text/html", body: { data: b64("<p>HTML fallback</p>") } }
    ] } });
    expect((await f.adapter.readHistory("100")).messages.map(item => item.text)).toEqual(["First usable plain text"]);
  });

  it("falls back to decodable HTML after undecodable plain and HTML parts", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    const invalid = Buffer.from([0xff]).toString("base64url");
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "multipart/alternative", headers, parts: [
      { mimeType: "text/plain", body: { data: invalid } },
      { mimeType: "text/html", body: { data: invalid } },
      { mimeType: "text/html", body: { data: b64("<script>hidden</script><p>Usable &amp; safe</p>") } }
    ] } });
    expect((await f.adapter.readHistory("100")).messages.map(item => item.text)).toEqual(["Usable & safe"]);
  });

  it("falls back to stripped HTML without scripts styles or markup", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "text/html", headers,
      body: { data: b64("<style>hidden</style><script>bad()</script><p>Hello &amp; café</p><p>World</p>") } } });
    const text = (await f.adapter.readHistory("100")).messages[0]?.text;
    expect(text).toContain("Hello & café"); expect(text).toContain("World"); expect(text).not.toMatch(/hidden|bad\(\)|[<>]/);
  });

  it("sends a base64url RFC 2822 reply in the original Gmail thread", async () => {
    const f = fixture(); await f.adapter.reply(inbound(), "Answer: café 世界");
    const call = f.gmailCalls()[0]!;
    expect(call.url.href).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send"); expect(call.init?.method).toBe("POST");
    const body = JSON.parse(String(call.init?.body)) as { threadId: string; raw: string };
    expect(body.threadId).toBe("gmail-thread"); expect(body.raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const raw = Buffer.from(body.raw, "base64url").toString("utf8"), [headers, content] = raw.split("\r\n\r\n");
    expect(headers).toContain(`From: ${ADDRESS}\r\n`); expect(headers).toContain("To: ada@example.test\r\n");
    expect(headers).toContain("Subject: Re: A question\r\n");
    expect(headers).toContain("In-Reply-To: <m1@example.test>\r\n");
    expect(headers).toContain("References: <root@example.test> <m1@example.test>\r\n");
    expect(headers).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(Buffer.from(content!, "base64").toString("utf8")).toBe("Answer: café 世界");
  });

  it("sends a new message in a thread of its own to one mailbox with a random Message-ID", async () => {
    const f = fixture();
    const sent = await f.adapter.send({ to: "boss@example.test", subject: "Approval required (greet)", text: "Code: café" });
    const again = await f.adapter.send({ to: "boss@example.test", subject: "Approval required (greet)", text: "again" });
    expect(sent).toMatchObject({ id: "sent-1", threadId: "gmail-thread" });
    expect(sent.messageId).toMatch(/^<omega-[0-9a-f]{32}@example\.test>$/); expect(again.messageId).not.toBe(sent.messageId);
    const body = JSON.parse(String(f.gmailCalls()[0]!.init?.body)) as Record<string, string>;
    expect(Object.keys(body)).toEqual(["raw"]);
    const [headers, content] = Buffer.from(body.raw!, "base64url").toString("utf8").split("\r\n\r\n");
    expect(headers).toContain(`From: ${ADDRESS}\r\n`); expect(headers).toContain("To: boss@example.test\r\n");
    expect(headers).toContain("Subject: Approval required (greet)\r\n"); expect(headers).toContain(`Message-ID: ${sent.messageId}\r\n`);
    expect(headers).not.toMatch(/In-Reply-To|References|^Cc|^Bcc/im);
    expect(Buffer.from(content!, "base64").toString("utf8")).toBe("Code: café");
  });

  it("refuses to send to a list, a display name, header injection or without a Gmail thread id, without provider detail", async () => {
    const f = fixture();
    for (const message of [{ to: "a@example.test, b@example.test", subject: "s", text: "t" }, { to: "Boss <boss@example.test>", subject: "s", text: "t" },
      { to: "boss@example.test", subject: "s\r\nBcc: x@example.test", text: "t" }, { to: "boss@example.test\r\nBcc: x@example.test", subject: "s", text: "t" },
      { to: "boss@example.test", subject: "", text: "t" }]) {
      await expect(f.adapter.send(message)).rejects.toThrow("Gmail channel operation failed");
    }
    expect(f.gmailCalls()).toEqual([]);
    const g = fixture(); g.state.gmailStatus = 500;
    await expect(g.adapter.send({ to: "boss@example.test", subject: "s", text: "t" })).rejects.toThrow(/^Gmail channel operation failed$/);
  });

  it("retains Re: rather than duplicating it and encodes non-ASCII subjects", async () => {
    const f = fixture(); await f.adapter.reply({ ...inbound(), subject: "Re: A question" }, "answer");
    await f.adapter.reply({ ...inbound(), subject: "café 世界" }, "answer");
    const raws = f.gmailCalls().map(call => Buffer.from(JSON.parse(String(call.init?.body)).raw, "base64url").toString("utf8"));
    expect(raws[0]).toContain("Subject: Re: A question\r\n");
    expect(raws[1]).toContain(`Subject: =?UTF-8?B?${Buffer.from("Re: café 世界").toString("base64")}?=\r\n`);
  });

  it.each(["subject", "from", "messageId", "references"] as const)("refuses CR/LF in %s before sending", async field => {
    const f = fixture();
    await expect(f.adapter.reply({ ...inbound(), [field]: "unsafe\r\nBcc: victim@example.test" }, "answer")).rejects.toThrow("Gmail channel operation failed");
    expect(f.gmailCalls()).toEqual([]); expect(f.tokenCalls()).toEqual([]);
  });

  it("one undecodable message is skipped without stalling later mail or the cursor", async () => {
    const f = fixture();
    const bad = message("bad", "stranger@example.test");
    bad.payload.body.data = Buffer.from([0x48, 0xe9, 0xff, 0x41]).toString("base64url"); // not UTF-8
    f.messages.bad = bad;
    f.state.pages = [{ historyId: "103", history: [{ messagesAdded: ["bad", "m1"].map(id => ({ message: { id } })) }] }];
    const result = await f.adapter.readHistory("100");
    expect(result.historyId).toBe("103"); expect(result.messages).toEqual([{ ...inbound(), text: "Hello, café 世界" }]);
  });

  it.each(["outsider@example.test, Ada <ada@example.test>", "outsider@example.test; Ada <ada@example.test>", "Ada <ada@example.test>, Eve <eve@example.test>"])(
    "a From address list (%s) is not admitted as one sender", async from => {
      const f = fixture(); f.messages.m1 = message("m1", from);
      expect((await f.adapter.readHistory("100")).messages).toEqual([]);
    });

  it.each([
    'bad@evil.test (x") , "y" <ok@allowed.test>',
    '(x") bad@evil.test, (y") <ok@allowed.test>',
    '(outer (x")) bad@evil.test, (outer (y")) <ok@allowed.test>',
    String.raw`(x\") bad@evil.test, (y") <ok@allowed.test>`,
    String.raw`(outer \(x") bad@evil.test; (y") <ok@allowed.test>`
  ])("refuses From lists obscured by quote-bearing comments (%s)", async from => {
    const f = fixture(); f.messages.m1 = message("m1", from);
    expect((await f.adapter.readHistory("100")).messages).toEqual([]);
  });

  it.each([
    '"Ada (QA)" <ok@allowed.test> (work)',
    'ok@allowed.test (Ada)',
    '(outer (team, primary; <ignored@comment.test>)) ok@allowed.test',
    String.raw`"Ada \"QA\", Team" <OK@allowed.test> (work)`,
    String.raw`ok@allowed.test (Ada (work) \"QA\")`
  ])("extracts one From mailbox with comments or a quoted display name (%s)", async from => {
    const f = fixture(); f.messages.m1 = message("m1", from);
    expect((await f.adapter.readHistory("100")).messages.map(item => item.from)).toEqual(["ok@allowed.test"]);
  });

  it.each([
    'Friends: <ok@allowed.test>;',
    'Friends: <ok@allowed.test>',
    'Ada <ok@allowed.test> Eve <other@allowed.test>',
    '"Ada <ok@allowed.test>',
    'Ada (work <ok@allowed.test>',
    'Ada ) <ok@allowed.test>',
    'Ada <ok@allowed.test',
    'Ada <ok@allowed.test> (work'
  ])("refuses ambiguous or unbalanced From syntax (%s)", async from => {
    const f = fixture(); f.messages.m1 = message("m1", from);
    expect((await f.adapter.readHistory("100")).messages).toEqual([]);
  });

  it("a quoted display name with a comma is still one mailbox; duplicate From headers are refused", async () => {
    const f = fixture(); f.messages.m1 = message("m1", '"Lovelace, Ada" <ada@example.test>');
    expect((await f.adapter.readHistory("100")).messages.map(item => item.from)).toEqual(["ada@example.test"]);
    const twice = message("m1");
    twice.payload.headers.push({ name: "From", value: "Eve <eve@example.test>" });
    f.messages.m1 = twice;
    expect((await f.adapter.readHistory("100")).messages).toEqual([]);
  });

  it("rejects a CR/LF From header rather than treating its display name as an address", async () => {
    const f = fixture(); f.messages.m1 = message("m1", "Ada <ada@example.test>\r\nBcc: victim@example.test");
    expect((await f.adapter.readHistory("100")).messages).toEqual([]);
  });

  it("exposes a host-only accessToken sharing the refresh cache and credential hook with Gmail operations", async () => {
    const f = fixture();
    expect(await f.adapter.accessToken()).toBe(f.accessToken);
    await f.adapter.readHistory("100");
    expect(await f.adapter.accessToken()).toBe(f.accessToken);
    expect(f.tokenCalls()).toHaveLength(1); expect(f.held).toEqual([f.accessToken]);
    f.state.now += 3_601_000;
    expect(await f.adapter.accessToken()).toBe(f.accessToken);
    expect(f.tokenCalls()).toHaveLength(2); expect(f.held).toEqual([f.accessToken, f.accessToken]);
    f.state.now += 3_601_000; f.state.tokenStatus = 400;
    await expect(f.adapter.accessToken()).rejects.toThrow(/^Gmail channel operation failed$/);
  });

  it("uses a host token deadline while sharing refreshes, cached tokens, and the credential hook", async () => {
    const f = fixture(), watch = new AbortController();
    expect(await Promise.all([f.adapter.accessToken(watch.signal), f.adapter.accessToken(watch.signal)])).toEqual([f.accessToken, f.accessToken]);
    expect(f.tokenCalls()).toHaveLength(1); expect(f.tokenCalls()[0]?.init?.signal).toBe(watch.signal);
    await f.adapter.readHistory("100"); expect(f.tokenCalls()).toHaveLength(1); expect(f.held).toEqual([f.accessToken]);
    f.state.now += 3_601_000;
    const stop = new AbortController(); expect(await f.adapter.accessToken(stop.signal)).toBe(f.accessToken);
    expect(f.tokenCalls()).toHaveLength(2); expect(f.tokenCalls()[1]?.init?.signal).toBe(stop.signal);
    expect(f.held).toEqual([f.accessToken, f.accessToken]);
  });

  it("coalesces OAuth refreshes and caches the access token until expiry", async () => {
    const f = fixture(); await Promise.all([f.adapter.readHistory("100"), f.adapter.reply(inbound(), "one")]);
    await f.adapter.reply(inbound(), "two"); expect(f.tokenCalls()).toHaveLength(1); expect(f.held).toEqual([f.accessToken]);
    const form = new URLSearchParams(String(f.tokenCalls()[0]?.init?.body));
    expect(Object.fromEntries(form)).toEqual({ grant_type: "refresh_token", client_id: f.clientId, client_secret: f.clientSecret, refresh_token: f.refreshToken });
    expect(f.tokenCalls()[0]?.init?.method).toBe("POST");
    f.state.now += 3_601_000; await f.adapter.reply(inbound(), "three"); expect(f.tokenCalls()).toHaveLength(2);
  });

  it("does not expose Google credential echoes in failed OAuth or Gmail errors", async () => {
    const f = fixture(); f.state.tokenStatus = 400;
    await expect(f.adapter.readHistory("100")).rejects.toThrow(/^Gmail channel operation failed$/);
    f.state.tokenStatus = 200; f.state.gmailStatus = 401;
    await expect(f.adapter.reply(inbound(), "answer")).rejects.toThrow(/^Gmail channel operation failed$/);
  });
});

describe("Gmail Authentication-Results", () => {
  const withHeaders = (...values: string[]) => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "text/plain", body: { data: b64("Hello, café 世界") },
      headers: [...values.map(value => ({ name: "Authentication-Results", value })), ...headers] } });
    return f;
  };
  const GOOGLE = "mx.google.com; dkim=pass header.i=@example.test header.s=s1 header.b=abc; dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=example.test";
  it("takes only the topmost Authentication-Results, and only when its authserv-id is mx.google.com (fi-security rule)", async () => {
    const top = async (...values: string[]) => (await withHeaders(...values).adapter.readHistory("100")).messages[0]?.authenticationResults;
    // A sender-supplied header on top: Google's lower one is never searched for.
    expect(await top("attacker.example; dmarc=pass header.from=example.test", GOOGLE)).toBeUndefined();
    // Two Google stamps are ambiguous (duplicated first): neither counts.
    expect(await top(GOOGLE, "mx.google.com; dmarc=fail header.from=example.test")).toBeUndefined();
    // Google's on top: a lower header from anyone else is ignored.
    expect(await top(GOOGLE, "attacker.example; dmarc=pass header.from=evil.test")).toBe(GOOGLE);
  });
  it("never reads ARC-Authentication-Results or X-* look-alikes as Authentication-Results (fi-security)", async () => {
    const named = (name: string, value: string) => {
      const f = fixture(), headers = message("m1").payload.headers;
      f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "text/plain", body: { data: b64("Hello") },
        headers: [{ name, value }, ...headers] } });
      return f;
    };
    for (const name of ["ARC-Authentication-Results", "X-Authentication-Results", "X-Original-Authentication-Results", "Authentication-Results-Original"]) {
      const value = name.startsWith("ARC") ? `i=1; ${GOOGLE}` : GOOGLE;
      expect((await named(name, value).adapter.readHistory("100")).messages[0]).not.toHaveProperty("authenticationResults");
    }
    // A look-alike on top does not displace the real topmost Authentication-Results.
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "text/plain", body: { data: b64("Hello") },
      headers: [{ name: "ARC-Authentication-Results", value: "i=1; mx.google.com; dmarc=fail" }, { name: "Authentication-Results", value: GOOGLE }, ...headers] } });
    expect((await f.adapter.readHistory("100")).messages[0]?.authenticationResults).toBe(GOOGLE);
  });
  it("drops a topmost Google header with control or line-separator characters or over 4,096 characters, and never falls through to a lower one (lens #6346 P2)", async () => {
    const top = async (...values: string[]) => (await withHeaders(...values).adapter.readHistory("100")).messages[0]?.authenticationResults;
    expect(await top(`${GOOGLE}\u0000`, GOOGLE)).toBeUndefined();
    for (const bad of [`mx.google.com; dkim=fail\r\n dmarc=pass header.from=example.test`, "mx.google.com; dkim=fail\n dmarc=pass header.from=example.test",
      "mx.google.com; dkim=fail\tdmarc=pass", "mx.google.com; dkim=fail\u007f; dmarc=pass header.from=example.test",
      "mx.google.com; dkim=fail\u2028dmarc=pass header.from=example.test", `${GOOGLE} ${"x".repeat(4_100)}`]) {
      expect(await top(bad)).toBeUndefined();
    }
  });
  it("reads the header name case-insensitively", async () => {
    const f = fixture(), headers = message("m1").payload.headers;
    f.messages.m1 = message("m1", "ada@example.test", { payload: { mimeType: "text/plain", body: { data: b64("Hello") },
      headers: [{ name: "authentication-results", value: GOOGLE }, ...headers] } });
    expect((await f.adapter.readHistory("100")).messages[0]?.authenticationResults).toBe(GOOGLE);
  });
  it("matches the authserv-id case-insensitively and exactly", async () => {
    const upper = await withHeaders("MX.GOOGLE.COM; dmarc=pass header.from=example.test").adapter.readHistory("100");
    expect(upper.messages[0]?.authenticationResults).toBe("MX.GOOGLE.COM; dmarc=pass header.from=example.test");
    for (const forged of ["mx.google.com.evil.test; dmarc=pass", "evil-mx.google.com; dmarc=pass", "dmarc=pass; mx.google.com"]) {
      expect((await withHeaders(forged).adapter.readHistory("100")).messages[0]).not.toHaveProperty("authenticationResults");
    }
  });
  it("(control) leaves the message unchanged when no Google-stamped header exists", async () => {
    const f = withHeaders("attacker.example; dmarc=pass header.from=example.test");
    expect((await f.adapter.readHistory("100")).messages).toEqual([{ ...inbound(), text: "Hello, café 世界" }]);
  });
  it("(control) drops a header with control characters instead of surfacing it", async () => {
    const f = withHeaders("mx.google.com; dmarc=pass\u0000header.from=example.test");
    expect((await f.adapter.readHistory("100")).messages[0]).not.toHaveProperty("authenticationResults");
  });
});
