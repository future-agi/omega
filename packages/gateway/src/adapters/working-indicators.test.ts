import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSlackAdapter } from "./slack.js";
import { createTeamsAdapter } from "./teams.js";
import { createTelegramAdapter } from "./telegram.js";
import { createWhatsAppAdapter } from "./whatsapp.js";

type Call = { url: string; init?: RequestInit };
const SERVICE = "https://smba.trafficmanager.net/teams/";
const bodyOf = (call: Call | undefined) => JSON.parse(String(call?.init?.body)) as Record<string, unknown>;

describe("Teams typing activity", () => {
  function fixture(status = 200) {
    const calls: Call[] = [], password = randomBytes(32).toString("hex");
    const transport: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), ...(init === undefined ? {} : { init }) });
      if (String(url).includes("/oauth2/v2.0/token")) return Response.json({ access_token: "fixture-access", expires_in: 3600, token_type: "Bearer" });
      return status === 200 ? Response.json({ id: "typing-1" }) : Response.json({ error: password }, { status });
    };
    const adapter = createTeamsAdapter({ appId: "fixture-app", appPassword: password, serviceUrl: SERVICE, fetch: transport }) as unknown as {
      showTyping(chatId: string): Promise<boolean>;
    };
    return { calls, adapter, password };
  }

  it("posts a typing activity to the conversation with the connector token", async () => {
    const f = fixture();
    expect(await f.adapter.showTyping("conversation/1")).toBe(true);
    expect(f.calls[1]?.url).toBe(`${SERVICE}v3/conversations/conversation%2F1/activities`);
    expect(f.calls[1]?.init?.method).toBe("POST");
    expect(new Headers(f.calls[1]?.init?.headers).get("authorization")).toBe("Bearer fixture-access");
    expect(bodyOf(f.calls[1])).toEqual({ type: "typing" });
  });

  it("reports a failed activity as a bare false without throwing", async () => {
    const f = fixture(500);
    const result = await f.adapter.showTyping("conversation/1");
    expect(result).toBe(false);
    expect(JSON.stringify(result)).not.toContain(f.password);
  });
});

describe("WhatsApp read receipt with typing indicator", () => {
  it("marks the inbound message read and asks for the text typing indicator", async () => {
    const calls: Call[] = [];
    const adapter = createWhatsAppAdapter({ accessToken: "fixture-token", phoneNumberId: "1555", fetch: async (url, init) => {
      calls.push({ url: String(url), ...(init === undefined ? {} : { init }) }); return Response.json({ success: true });
    } }) as unknown as { markReadWithTyping(messageId: string): Promise<boolean> };
    expect(await adapter.markReadWithTyping("wamid.one")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toMatch(/\/1555\/messages$/);
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer fixture-token");
    expect(bodyOf(calls[0])).toEqual({ messaging_product: "whatsapp", status: "read", message_id: "wamid.one", typing_indicator: { type: "text" } });
  });

  it("reports an error response or a thrown transport as false", async () => {
    const make = (fetchImpl: typeof fetch) => createWhatsAppAdapter({ accessToken: "fixture-token", phoneNumberId: "1555", fetch: fetchImpl }) as unknown as
      { markReadWithTyping(messageId: string): Promise<boolean> };
    expect(await make(async () => Response.json({ error: { message: "secret detail" } })).markReadWithTyping("wamid.one")).toBe(false);
    expect(await make(async () => { throw new Error("socket closed"); }).markReadWithTyping("wamid.one")).toBe(false);
  });
});

describe("Telegram typing action", () => {
  type Typing = { typing(chatId: string, options?: { readonly threadId?: string }): Promise<boolean> };
  const make = (fetchImpl: typeof fetch) => createTelegramAdapter({ botToken: "123:fixture", fetch: fetchImpl }) as unknown as Typing;

  it("sends typing to the chat and its forum topic, and resolves true when Telegram accepts it", async () => {
    const calls: Call[] = [];
    const adapter = make(async (url, init) => { calls.push({ url: String(url), ...(init === undefined ? {} : { init }) }); return Response.json({ ok: true, result: true }); });
    expect(await adapter.typing("-1001", { threadId: "10" })).toBe(true);
    expect(await adapter.typing("555")).toBe(true);
    expect(calls.map(call => call.url)).toEqual(["https://api.telegram.org/bot123:fixture/sendChatAction", "https://api.telegram.org/bot123:fixture/sendChatAction"]);
    expect(bodyOf(calls[0])).toEqual({ chat_id: "-1001", action: "typing", message_thread_id: 10 });
    expect(bodyOf(calls[1])).toEqual({ chat_id: "555", action: "typing" });
  });

  it("resolves false for a refusal or a thrown transport, without throwing", async () => {
    expect(await make(async () => Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 })).typing("555")).toBe(false);
    expect(await make(async () => { throw new Error("socket closed"); }).typing("555")).toBe(false);
  });
});

describe("Slack indicators", () => {
  function fixture(reply: unknown = { ok: true }) {
    const calls: Call[] = [];
    const adapter = createSlackAdapter({ botToken: "xoxb-fixture", fetch: async (url, init) => {
      calls.push({ url: String(url), ...(init === undefined ? {} : { init }) }); return Response.json(reply);
    } }) as unknown as {
      addReaction(chatId: string, ts: string, name: string): Promise<boolean>;
      removeReaction(chatId: string, ts: string, name: string): Promise<boolean>;
      setThreadStatus(chatId: string, threadTs: string, status: string): Promise<boolean>;
    };
    return { calls, adapter };
  }

  it("adds and removes a reaction on the triggering message", async () => {
    const f = fixture();
    expect(await f.adapter.addReaction("C1", "170.1", "eyes")).toBe(true);
    expect(await f.adapter.removeReaction("C1", "170.1", "eyes")).toBe(true);
    expect(f.calls.map(call => call.url)).toEqual(["https://slack.com/api/reactions.add", "https://slack.com/api/reactions.remove"]);
    expect(bodyOf(f.calls[0])).toEqual({ channel: "C1", timestamp: "170.1", name: "eyes" });
    expect(bodyOf(f.calls[1])).toEqual({ channel: "C1", timestamp: "170.1", name: "eyes" });
    expect(new Headers(f.calls[0]?.init?.headers).get("authorization")).toBe("Bearer xoxb-fixture");
  });

  it("sets an assistant thread status", async () => {
    const f = fixture();
    expect(await f.adapter.setThreadStatus("D1", "170.0", "is working...")).toBe(true);
    expect(f.calls[0]?.url).toBe("https://slack.com/api/assistant.threads.setStatus");
    expect(bodyOf(f.calls[0])).toEqual({ channel_id: "D1", thread_ts: "170.0", status: "is working..." });
  });

  it("reports ok:false (such as a missing scope) as false", async () => {
    const f = fixture({ ok: false, error: "missing_scope" });
    expect(await f.adapter.addReaction("C1", "170.1", "eyes")).toBe(false);
  });
});

describe("each indicator call has its own 5 second deadline and refuses redirects (lens #8513 P2-1)", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  // A transport that never answers a platform call; only the call's own signal can end it.
  const hung = (calls: Call[]): typeof fetch => async (url, init) => {
    calls.push({ url: String(url), ...(init === undefined ? {} : { init }) });
    if (String(url).includes("/oauth2/v2.0/token")) return Response.json({ access_token: "fixture-access", expires_in: 3600, token_type: "Bearer" });
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
  };
  // The 5 second deadline elapses at once; any other deadline keeps its length.
  const shortDeadline = () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => original(ms === 5_000 ? 20 : ms));
  };
  const within = <T>(work: Promise<T>) => Promise.race([work, new Promise<string>(resolve => setTimeout(() => resolve("hung"), 1_000))]);

  it("Slack addReaction, removeReaction and setThreadStatus resolve false when Slack never answers", async () => {
    const timeout = shortDeadline(), calls: Call[] = [];
    const adapter = createSlackAdapter({ botToken: "xoxb-fixture", fetch: hung(calls) }) as unknown as {
      addReaction(chatId: string, ts: string, name: string): Promise<boolean>;
      removeReaction(chatId: string, ts: string, name: string): Promise<boolean>;
      setThreadStatus(chatId: string, threadTs: string, status: string): Promise<boolean>;
    };
    expect(await within(adapter.addReaction("C1", "170.1", "eyes"))).toBe(false);
    expect(await within(adapter.removeReaction("C1", "170.1", "eyes"))).toBe(false);
    expect(await within(adapter.setThreadStatus("D1", "170.0", ""))).toBe(false);
    expect(timeout.mock.calls.filter(call => call[0] === 5_000)).toHaveLength(3);
    expect(calls.map(call => call.init?.redirect)).toEqual(["error", "error", "error"]);
  });

  it("WhatsApp markReadWithTyping resolves false when the Cloud API never answers", async () => {
    const timeout = shortDeadline(), calls: Call[] = [];
    const adapter = createWhatsAppAdapter({ accessToken: "fixture-token", phoneNumberId: "1555", fetch: hung(calls) }) as unknown as
      { markReadWithTyping(messageId: string): Promise<boolean> };
    expect(await within(adapter.markReadWithTyping("wamid.one"))).toBe(false);
    expect(timeout.mock.calls.filter(call => call[0] === 5_000)).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe("error");
  });

  it("Telegram typing resolves false within 5 seconds when the Bot API never answers", async () => {
    const timeout = shortDeadline(), calls: Call[] = [];
    const adapter = createTelegramAdapter({ botToken: "123:fixture", fetch: hung(calls) }) as unknown as { typing(chatId: string): Promise<boolean> };
    expect(await within(adapter.typing("555"))).toBe(false);
    expect(timeout.mock.calls.filter(call => call[0] === 5_000)).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe("error");
  });

  it("Teams showTyping resolves false within 5 seconds when the connector never answers", async () => {
    const timeout = shortDeadline(), calls: Call[] = [];
    const adapter = createTeamsAdapter({ appId: "fixture-app", appPassword: randomBytes(32).toString("hex"), serviceUrl: SERVICE, fetch: hung(calls) }) as unknown as {
      showTyping(chatId: string): Promise<boolean>;
    };
    expect(await within(adapter.showTyping("conversation/1"))).toBe(false);
    expect(timeout.mock.calls.filter(call => call[0] === 5_000)).toHaveLength(1);
    expect(calls.at(-1)?.init?.redirect).toBe("error");
  });
});
