import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as TwilioModule from "./twilio.js";
import type { TwilioFetch, TwilioToolName, TwilioToolsOptions } from "./twilio.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let twilio: typeof TwilioModule;
beforeEach(async () => {
  twilio ??= await import("./twilio.js");
});

const ACCOUNT = "AC00000000000000000000000000000001";
const USERNAME = "fixture-twilio-user";
const PASSWORD = "fixture-twilio-token";
const BASIC = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;
const ROOT = `/2010-04-01/Accounts/${ACCOUNT}`;
const SM = "SM00000000000000000000000000000001";
const MM = "MM00000000000000000000000000000002";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: URLSearchParams | undefined;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: TwilioFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : new URLSearchParams(init.body),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<TwilioToolsOptions> & { fetch: TwilioFetch }): Map<string, ToolDefinition> {
  return new Map(twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: TwilioToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: TwilioToolName[] = ["twilio_list_messages", "twilio_get_message", "twilio_list_calls"];
const WRITE_TOOLS: TwilioToolName[] = ["twilio_send_message"];
const DELETE_TOOLS: TwilioToolName[] = ["twilio_delete_message"];

describe("createTwilioTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => twilio.createTwilioTools({ accountSid: ACCOUNT })).toThrow(TypeError);
    expect(() => twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, getCredentials: () => ({ username: USERNAME, password: PASSWORD }) })).toThrow(/exactly one/);
    expect(() => twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME })).toThrow(TypeError);
    expect(() => twilio.createTwilioTools({ accountSid: ACCOUNT, password: PASSWORD })).toThrow(TypeError);
    expect(() => twilio.createTwilioTools({ username: USERNAME, password: PASSWORD })).toThrow(TypeError);
    expect(() => twilio.createTwilioTools({ accountSid: "AC123", username: USERNAME, password: PASSWORD })).toThrow(TypeError);
    expect(() => twilio.createTwilioTools(null as unknown as TwilioToolsOptions)).toThrow(TypeError);
    for (const password of [`${PASSWORD} x`, `${PASSWORD}\u0000`, `${PASSWORD}é`, ""]) {
      try {
        twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(PASSWORD);
      }
    }
    expect(() => twilio.createTwilioTools({ accountSid: ACCOUNT, username: "a:b", password: PASSWORD })).toThrow(TypeError);
    try {
      twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, maxResults: 100000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(PASSWORD);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const base = { accountSid: ACCOUNT, username: USERNAME, password: PASSWORD };
    for (const value of ["false", "true", 0, 1, null, {}, []]) {
      expect(() => twilio.createTwilioTools({ ...base, readOnly: value as unknown as boolean }), `readOnly ${String(value)}`).toThrow(TypeError);
      expect(() => twilio.createTwilioTools({ ...base, allowDelete: value as unknown as boolean }), `allowDelete ${String(value)}`).toThrow(TypeError);
    }
    for (const value of [0, -1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
      expect(() => twilio.createTwilioTools({ ...base, timeoutMs: value as unknown as number }), `timeoutMs ${String(value)}`).toThrow(TypeError);
    }
    expect(() => twilio.createTwilioTools({ ...base, timeoutMs: 1 })).not.toThrow();
    expect(() => twilio.createTwilioTools({ ...base, timeoutMs: 2147483647 })).not.toThrow();
    for (const value of [0, 1.5, twilio.TWILIO_MAX_RESULTS + 1, "5", null]) {
      expect(() => twilio.createTwilioTools({ ...base, maxResults: value as unknown as number }), `maxResults ${String(value)}`).toThrow(TypeError);
    }
    expect(twilio.TWILIO_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { messages: [], next_page_uri: null } }));
    const inherited = Object.create({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD }) as TwilioToolsOptions;
    expect(() => twilio.createTwilioTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false }) as TwilioToolsOptions, { accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, fetch });
    const map = new Map(twilio.createTwilioTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("twilio_send_message")).toBe(true);
    expect(map.has("twilio_delete_message")).toBe(true);
    await run(map, "twilio_list_messages", Object.assign(Object.create({ to: "+15550001111", from: "+15550002222" }) as JsonObject, {}));
    expect(requests[0]!.url.searchParams.get("To")).toBeNull();
    expect(requests[0]!.url.searchParams.get("From")).toBeNull();
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.dataClasses, name).toEqual(expect.any(Array));
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "basic" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("twilio_send_message")!.annotations!.risk).toBe("critical");
    expect(map.get("twilio_delete_message")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { sid: SM, status: "delivered" } }));
    const result = await run(tools({ fetch }), "twilio_get_message", { messageSid: SM });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin + request.url.pathname).toBe(`https://api.twilio.com${ROOT}/Messages/${SM}.json`);
    expect(request.headers.Authorization).toBe(BASIC);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain(Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64"));
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let n = 0;
    const map = new Map(twilio.createTwilioTools({ accountSid: ACCOUNT, getCredentials: async () => ({ username: USERNAME, password: `fixture-rotated-${++n}` }), fetch }).map((tool) => [tool.name, tool]));
    await run(map, "twilio_get_message", { messageSid: SM });
    await run(map, "twilio_get_message", { messageSid: SM });
    const secret = (n: number) => `Basic ${Buffer.from(`${USERNAME}:fixture-rotated-${n}`).toString("base64")}`;
    expect(requests.map((r) => r.headers.Authorization)).toEqual([secret(1), secret(2)]);
    const failing = new Map(twilio.createTwilioTools({ accountSid: ACCOUNT, getCredentials: () => { throw new Error(`vault said ${PASSWORD}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "twilio_get_message", { messageSid: SM }).catch((e: unknown) => e) as TwilioModule.TwilioToolError;
    expect(error).toMatchObject({ name: "TwilioToolError", code: "credential_unavailable" });
    expect(error.message).not.toContain(PASSWORD);
    const bad = new Map(twilio.createTwilioTools({ accountSid: ACCOUNT, getCredentials: () => ({ username: "a:b", password: "x" }), fetch }).map((tool) => [tool.name, tool]));
    await expect(run(bad, "twilio_get_message", { messageSid: SM })).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("read tools project compact JSON", async () => {
    const MESSAGE = {
      sid: SM, account_sid: ACCOUNT, from: "+15550002222", to: "+15550001111", body: "Hello there", status: "received", direction: "inbound",
      date_sent: "Tue, 03 Nov 2026 10:00:00 +0000", date_created: "x", price: "-0.0075", price_unit: "USD", num_segments: "1", error_code: null,
      uri: `${ROOT}/Messages/${SM}.json`, subresource_uris: { media: "/m" }, messaging_service_sid: null
    };
    const CALL = {
      sid: "CA00000000000000000000000000000003", from: "+15550002222", to: "+15550001111", status: "completed", duration: "42",
      start_time: "Tue, 03 Nov 2026 10:00:00 +0000", account_sid: ACCOUNT, price: "-0.01", caller_name: "Ada", uri: "/c", forwarded_from: null
    };
    const { fetch } = fakeFetch((request) => ({
      json: request.url.pathname.endsWith("/Calls.json") ? { calls: [CALL], next_page_uri: null }
        : request.url.pathname.endsWith("/Messages.json") ? { messages: [MESSAGE], next_page_uri: null } : MESSAGE
    }));
    const map = tools({ fetch });
    const projected = { sid: SM, from: "+15550002222", to: "+15550001111", body: "Hello there", status: "received", direction: "inbound", dateSent: "Tue, 03 Nov 2026 10:00:00 +0000" };
    expect(await run(map, "twilio_get_message", { messageSid: SM })).toEqual(projected);
    expect(await run(map, "twilio_list_messages")).toEqual({ messages: [projected], truncated: false });
    const calls = await run(map, "twilio_list_calls");
    expect(calls).toEqual({ calls: [{ sid: CALL.sid, from: "+15550002222", to: "+15550001111", status: "completed", duration: "42", startTime: "Tue, 03 Nov 2026 10:00:00 +0000" }], truncated: false });
    const text = JSON.stringify([await run(map, "twilio_get_message", { messageSid: SM }), calls]);
    for (const noise of ["price", "account_sid", "subresource", "caller_name", "Ada", ACCOUNT]) expect(text).not.toContain(noise);
    const long = fakeFetch(() => ({ json: { sid: SM, body: "b".repeat(5000) } }));
    const body = (await run(tools({ fetch: long.fetch }), "twilio_get_message", { messageSid: SM }) as { body: string }).body;
    expect(body.length).toBeLessThanOrEqual(twilio.TWILIO_MAX_BODY_CHARS);
  });

  it("sends list filters as query parameters", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { messages: [], calls: [], next_page_uri: null } }));
    const map = tools({ fetch });
    await run(map, "twilio_list_messages", { to: "+15550001111", from: "whatsapp:+15550002222", dateSentAfter: "2026-11-01" });
    expect(requests[0]!.url.pathname).toBe(`${ROOT}/Messages.json`);
    expect(requests[0]!.url.searchParams.get("To")).toBe("+15550001111");
    expect(requests[0]!.url.searchParams.get("From")).toBe("whatsapp:+15550002222");
    expect(requests[0]!.url.searchParams.get("DateSent>")).toBe("2026-11-01");
    await run(map, "twilio_list_calls", { status: "completed", to: "+15550001111" });
    expect(requests[1]!.url.pathname).toBe(`${ROOT}/Calls.json`);
    expect(requests[1]!.url.searchParams.get("Status")).toBe("completed");
    await expect(run(map, "twilio_list_calls", { status: "everything" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "twilio_list_messages", { dateSentAfter: "yesterday!" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE"
      ? { status: 204 }
      : { status: 201, json: { sid: SM, status: "queued", to: "+15550001111", from: "+15550002222", body: "On my way", price: "x" } });
    const map = tools({ fetch });
    expect(await run(map, "twilio_send_message", { to: "+15550001111", from: "+15550002222", body: "On my way" })).toEqual({
      sid: SM, status: "queued", to: "+15550001111", from: "+15550002222", body: "On my way"
    });
    expect(await run(map, "twilio_delete_message", { messageSid: SM })).toEqual({ deleted: true, messageSid: SM });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([`POST ${ROOT}/Messages.json`, `DELETE ${ROOT}/Messages/${SM}.json`]);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(requests[0]!.body!)).toEqual({ To: "+15550001111", From: "+15550002222", Body: "On my way" });
    expect(requests[1]!.body).toBeUndefined();
    expect(requests[1]!.headers["Content-Type"]).toBeUndefined();
  });

  it("send_message posts a form-encoded body", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { sid: SM, status: "queued" } }));
    const map = tools({ fetch });
    await run(map, "twilio_send_message", { to: "whatsapp:+15550001111", messagingServiceSid: "MG00000000000000000000000000000009", body: "a&b=c +d\nñ" });
    expect(requests[0]!.body!.get("Body")).toBe("a&b=c +d\nñ");
    expect(requests[0]!.body!.get("To")).toBe("whatsapp:+15550001111");
    expect(requests[0]!.body!.get("MessagingServiceSid")).toBe("MG00000000000000000000000000000009");
    expect(requests[0]!.body!.get("From")).toBeNull();
    expect([...requests[0]!.body!.keys()].sort()).toEqual(["Body", "MessagingServiceSid", "To"]);
    for (const input of [
      { to: "+15550001111", body: "x" },
      { to: "+15550001111", from: "+15550002222", messagingServiceSid: "MG00000000000000000000000000000009", body: "x" }
    ]) {
      await expect(run(map, "twilio_send_message", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "twilio_send_message", { to: "+15550001111", from: "+15550002222", body: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "twilio_send_message", { to: "+15550001111", from: "+15550002222", body: "x".repeat(1601) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("send_message refuses a body with an unpaired surrogate as invalid_input, before the credentials or Twilio", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { sid: SM, status: "queued" } }));
    const getCredentials = vi.fn(() => ({ username: USERNAME, password: PASSWORD }));
    const map = new Map(twilio.createTwilioTools({ accountSid: ACCOUNT, getCredentials, fetch }).map((tool) => [tool.name, tool]));
    for (const body of ["\ud83d", "a\udc00b", "x\ud83d"]) {
      const error: unknown = await run(map, "twilio_send_message", { to: "+15550001111", from: "+15550002222", body }).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(twilio.TwilioToolError);
      expect(error).toMatchObject({ code: "invalid_input" });
    }
    expect(getCredentials).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    await run(map, "twilio_send_message", { to: "+15550001111", from: "+15550002222", body: "ok 😀" });
    expect(requests[0]!.body!.get("Body")).toBe("ok 😀");
  });

  it("describes the send tool as SMS or WhatsApp text, not MMS, since it sends no media", () => {
    const { fetch } = fakeFetch();
    const description = tools({ fetch }).get("twilio_send_message")!.description;
    expect(description).toContain("SMS or WhatsApp text message");
    expect(description).not.toContain("MMS");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const msg = (n: number) => ({ sid: `SM${String(n).padStart(32, "0")}`, body: `m${n}` });
    const { fetch, requests } = fakeFetch((_request, index) => ({
      json: { messages: [msg(index * 2 + 1), msg(index * 2 + 2)], next_page_uri: `${ROOT}/Messages.json?PageSize=2&Page=${index + 1}&PageToken=PA${index}` }
    }));
    const result = await run(tools({ fetch, maxResults: 5, maxPages: 10 }), "twilio_list_messages") as { messages: JsonObject[]; truncated: boolean };
    expect(result.messages.map((m) => m.body)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(result.truncated).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.url.searchParams.get("Page")).toBeNull();
    expect(requests[1]!.url.searchParams.get("Page")).toBe("1");
    expect(requests[2]!.url.searchParams.get("PageToken")).toBe("PA1");
    for (const request of requests) expect(request.url.origin).toBe("https://api.twilio.com");

    const { fetch: two, requests: pages } = fakeFetch((_request, index) => ({ json: { messages: [msg(index + 1)], next_page_uri: `${ROOT}/Messages.json?Page=${index + 1}` } }));
    const limited = await run(tools({ fetch: two, maxResults: 50, maxPages: 2 }), "twilio_list_messages") as { messages: JsonObject[]; truncated: boolean };
    expect(pages).toHaveLength(2);
    expect(limited).toMatchObject({ truncated: true });
    expect(limited.messages).toHaveLength(2);

    const { fetch: last } = fakeFetch((_request, index) => ({ json: { messages: [msg(index + 1)], next_page_uri: index === 0 ? `${ROOT}/Messages.json?Page=1` : null } }));
    expect(await run(tools({ fetch: last }), "twilio_list_messages")).toMatchObject({ truncated: false, messages: [{ body: "m1" }, { body: "m2" }] });
  });

  it("refuses a next page link on another origin", async () => {
    for (const link of [
      "https://attacker.example/2010-04-01/Accounts/x/Messages.json",
      "//attacker.example/2010-04-01/Accounts/x/Messages.json",
      `https://api.twilio.com.attacker.example${ROOT}/Messages.json`,
      "/\\attacker.example/x",
      `${ROOT}/../Accounts/AC00000000000000000000000000000009/Messages.json`,
      `/2010-04-01/Accounts/AC00000000000000000000000000000009/Messages.json?Page=1`,
      "Messages.json?Page=1",
      `${ROOT}/Calls.json?Page=1`
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { messages: [{ sid: SM }], next_page_uri: link } }));
      await expect(run(tools({ fetch }), "twilio_list_messages"), link).rejects.toMatchObject({ name: "TwilioToolError", code: "invalid_response" });
      expect(requests, link).toHaveLength(1);
      expect(requests[0]!.url.origin).toBe("https://api.twilio.com");
    }
  });

  it("caps the JSON result by whole records and marks truncated", async () => {
    const big = "x".repeat(400);
    const { fetch } = fakeFetch(() => ({
      json: { messages: Array.from({ length: 100 }, (_v, i) => ({ sid: `SM${String(i).padStart(32, "0")}`, body: `${big}${i}`, to: "+15550001111", from: "+15550002222", status: "sent" })), next_page_uri: null }
    }));
    const result = await run(tools({ fetch, maxResults: 100 }), "twilio_list_messages") as { messages: JsonObject[]; truncated: boolean };
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(twilio.TWILIO_MAX_RESULT_BYTES);
    expect(result.truncated).toBe(true);
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThan(100);
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling Twilio", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const messageSid of [`../Calls/${SM}`, `${SM}/../x`, `${SM}?x=1`, `${SM}#x`, "SM1", "", "%2e%2e", `${SM}0`, `sm${"0".repeat(31)}1`, `XX${"0".repeat(32)}`, `SM${"g".repeat(32)}`, "S".repeat(500)]) {
      await expect(run(map, "twilio_get_message", { messageSid }), `sid ${messageSid}`).rejects.toMatchObject({ name: "TwilioToolError", code: "invalid_input" });
      await expect(run(map, "twilio_delete_message", { messageSid })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "twilio_get_message", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "twilio_get_message", { messageSid: 1001 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("refuses an accountSid, message sid or phone number of the wrong shape before calling Twilio", async () => {
    for (const accountSid of ["", "AC", `AC${"0".repeat(31)}`, `AC${"0".repeat(33)}`, `AC${"G".repeat(32)}`, `ac${"0".repeat(32)}`, `SK${"0".repeat(32)}`, `AC${"0".repeat(31)}/`, 5]) {
      expect(() => twilio.createTwilioTools({ accountSid: accountSid as string, username: USERNAME, password: PASSWORD }), String(accountSid)).toThrow(TypeError);
    }
    expect(() => twilio.createTwilioTools({ accountSid: `AC${"a".repeat(32)}`, username: USERNAME, password: PASSWORD })).not.toThrow();
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    expect(() => twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, fetch })).not.toThrow();
    await expect(run(map, "twilio_get_message", { messageSid: `SM${"0".repeat(31)}` })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "twilio_get_message", { messageSid: MM })).resolves.toBeDefined();
    requests.length = 0;
    for (const to of ["5550001111", "+0", "+1", "+1555000111122223333", "+1 555 000 1111", "+1555000111a", "whatsapp:5550001111", "whatsapp:", "WHATSAPP:+15550001111", "tel:+15550001111", "", "+15550001111\n", "+１５５５０００１１１１"]) {
      await expect(run(map, "twilio_send_message", { to, from: "+15550002222", body: "x" }), `to ${JSON.stringify(to)}`).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "twilio_list_messages", { from: to }), `from ${JSON.stringify(to)}`).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "twilio_send_message", { to: "+15550001111", messagingServiceSid: "MG1", body: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "twilio_send_message", { to: "+15550001111", from: "+15550002222", body: "x", extra: 1 } as JsonObject)).resolves.toBeDefined();
    expect(requests).toHaveLength(1);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 404,
      json: { code: 20404, message: `The requested resource was not found for ${PASSWORD} +15559998888`, more_info: "https://www.twilio.com/docs/errors/20404", status: 404 }
    }));
    const error = await run(tools({ fetch }), "twilio_get_message", { messageSid: SM }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(twilio.TwilioToolError);
    expect(error).toMatchObject({ code: "not_found", status: 404, twilioCode: "20404" });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const secret of [PASSWORD, "requested resource", "+15559998888", "more_info"]) expect(text).not.toContain(secret);
    expect((error as Error).message).toBe("Twilio twilio_get_message failed: HTTP 404 (20404).");

    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [400, "http_error"], [500, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch: failing } = fakeFetch(() => ({ status, json: { code: `bad ${PASSWORD}`, message: PASSWORD } }));
      const failed = await run(tools({ fetch: failing }), "twilio_get_message", { messageSid: SM }).catch((e: unknown) => e) as TwilioModule.TwilioToolError;
      expect(failed, String(status)).toMatchObject({ code, status });
      expect(failed.twilioCode).toBeUndefined();
      expect(failed.message).toBe(`Twilio twilio_get_message failed: HTTP ${status}.`);
    }
    const { fetch: html } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html }), "twilio_get_message", { messageSid: SM })).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: moved } = fakeFetch(() => ({ status: 302 }));
    await expect(run(tools({ fetch: moved }), "twilio_get_message", { messageSid: SM })).rejects.toMatchObject({ code: "http_error", status: 302 });
    const dropped: TwilioFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} ${PASSWORD}`); };
    const lost = await run(tools({ fetch: dropped }), "twilio_get_message", { messageSid: SM }).catch((e: unknown) => e) as TwilioModule.TwilioToolError;
    expect(lost).toMatchObject({ code: "http_error" });
    expect(lost.message).not.toContain(PASSWORD);
    expect(lost.message).not.toContain("ECONNREFUSED");
  });

  it("times out a request that ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const deaf: TwilioFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: deaf, timeoutMs: 50 }), "twilio_get_message", { messageSid: SM }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "twilio_get_message", { messageSid: SM }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const slow: TwilioFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: slow }), "twilio_get_message", { messageSid: SM }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });
});

describe("in a run", () => {
  function sendModel() {
    return scriptedModel({ id: "twilio-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "twilio_send_message", arguments: { to: "+15550001111", from: "+15550002222", body: "On my way" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Twilio is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { sid: SM } }));
    const model = sendModel();
    const output = await runAgent({ name: "Texts", model: model.id, tools: twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, fetch }) }, "Text them.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "twilio_send_message", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(PASSWORD);
  });

  it("asks approveTool with the send's critical risk, and calls Twilio only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { sid: SM, status: "queued" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = sendModel();
    const denied = await runAgent({ name: "Texts", model: model.id, tools: twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, fetch }) }, "Text them.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "twilio_send_message", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = sendModel();
    const approved = await runAgent({ name: "Texts", model: model.id, tools: twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, fetch }) }, "Text them.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { sid: SM, status: "queued" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(PASSWORD);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { messages: [{ sid: SM, body: "hi", direction: "inbound" }], next_page_uri: null } }));
    const model = scriptedModel({ id: "twilio-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "twilio_list_messages", arguments: {} }] },
      "Read."
    ] });
    const output = await runAgent({ name: "Texts", model: model.id, tools: twilio.createTwilioTools({ accountSid: ACCOUNT, username: USERNAME, password: PASSWORD, fetch, readOnly: true }) }, "Latest?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { messages: [{ sid: SM, body: "hi" }] } });
    expect(requests).toHaveLength(1);
  });
});
