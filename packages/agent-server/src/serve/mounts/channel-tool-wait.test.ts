// A tool call that needs approval, asked for from a chat: the chat is told that the call waits in Studio, without buttons,
// its next message is answered meanwhile, and the answer follows the decision. A real `omega serve` server with a real app,
// once per channel; the chat services are answered here, through the global fetch.
import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  listInterrupts,
  resolveInterrupt,
  StudioClient,
  StudioClientError,
  type StudioRunView,
} from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startAgentServer,
  type AgentServerHandle,
  type AgentServerOptions,
} from "../agent-server.js";
import { mintServeToken } from "../token.js";
import { resetBuckets } from "./channel-cue.js";
import { CHANNEL_TOOL_WAIT_TEXT, joinChannelRun, joinWithinRequest } from "./channel-tool-wait.js";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const secret = () => randomBytes(32).toString("hex");
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEAMS = "https://smba.trafficmanager.net/teams/";
const now = () => Math.floor(Date.now() / 1000);
const base64 = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
function jwt(kid: string, claims: Record<string, unknown>) {
  const value = `${base64({ alg: "RS256", kid })}.${base64({ ...claims, exp: now() + 3600 })}`;
  return `Bearer ${value}.${sign("RSA-SHA256", Buffer.from(value), keys.privateKey).toString("base64url")}`;
}
const jwks = (kid: string) =>
  Response.json({
    keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
  });

const env = {
  SLACK_SIGNING: secret(),
  SLACK_BOT: secret(),
  TEAMS_PASSWORD: secret(),
  TELEGRAM_BOT: `123456789:${secret()}`,
  TELEGRAM_SECRET: secret(),
  WA_VERIFY: secret(),
  WA_SECRET: secret(),
  WA_ACCESS: secret(),
  GMAIL_ID: secret(),
  GMAIL_SECRET: secret(),
  GMAIL_REFRESH: secret(),
};
const MAILBOX = "agent@example.test";
const ref = (name: keyof typeof env) => ({ env: name });
const common = { deploymentId: "tool-wait", entryId: "helper" };

/** What a chat was sent, one row per call that shows text there. */
let shown: { readonly text: string; readonly buttons: boolean }[] = [];
const show = (text: unknown, body: unknown) => {
  if (typeof text !== "string" || text === "") return;
  shown.push({
    text,
    buttons: /reply_markup|"actions"|"interactive"|attachments/.test(JSON.stringify(body)),
  });
};
const mails: { readonly id: string; readonly text: string }[] = [];
let sent = 0;

async function chatService(url: URL, init: RequestInit | undefined): Promise<Response | undefined> {
  const raw = typeof init?.body === "string" ? init.body : "";
  const body = raw.startsWith("{") ? JSON.parse(raw) : {};
  sent += 1;
  if (url.hostname === "slack.com") {
    if (!url.pathname.endsWith("conversations.replies"))
      show(body.text ?? body.markdown_text, body);
    return Response.json({ ok: true, ts: `1700000000.${100 + sent}`, messages: [] });
  }
  if (url.hostname === "api.telegram.org") {
    if (!/\/send(ChatAction|MessageDraft)$/.test(url.pathname)) show(body.text, body);
    return Response.json({ ok: true, result: { message_id: 900 + sent } });
  }
  if (url.hostname === "graph.facebook.com") {
    show(body.text?.body ?? body.interactive?.body?.text, body);
    return Response.json({ success: true, messages: [{ id: `wamid.${sent}` }] });
  }
  if (url.hostname === "login.microsoftonline.com")
    return Response.json({ access_token: secret(), expires_in: 3600, token_type: "Bearer" });
  if (url.href === "https://login.botframework.com/v1/.well-known/openidconfiguration")
    return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
  if (url.hostname === "login.botframework.com") return jwks("teams");
  if (url.href.startsWith(TEAMS)) {
    if (body.type === "message") show(body.text, body);
    return Response.json({ id: `activity-${sent}` }, { status: 201 });
  }
  if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return jwks("gmail");
  if (url.hostname === "oauth2.googleapis.com")
    return Response.json({ access_token: secret(), expires_in: 3600 });
  if (url.hostname === "gmail.googleapis.com") {
    if (url.pathname.endsWith("/history")) {
      const from = Number(url.searchParams.get("startHistoryId")) - 100;
      return Response.json({
        historyId: String(100 + mails.length),
        history: mails.slice(from).map(({ id }) => ({ messagesAdded: [{ message: { id } }] })),
      });
    }
    if (url.pathname.endsWith("/messages/send")) {
      const mail = Buffer.from(String(body.raw), "base64url").toString("utf8");
      const part = /content-type: text\/plain[\s\S]*?\r\n\r\n([\s\S]*?)(\r\n--|$)/i.exec(mail);
      const content = part?.[1] ?? mail;
      show(
        /content-transfer-encoding: base64/i.test(mail)
          ? Buffer.from(content, "base64").toString("utf8")
          : content,
        {},
      );
      return Response.json({ id: `sent-${sent}`, threadId: "mail-thread" });
    }
    const mail = mails.find(({ id }) => url.pathname.endsWith(`/${id}`));
    if (mail === undefined) return Response.json({}, { status: 404 });
    const headers = [
      { name: "From", value: "Ada <ada@example.test>" },
      { name: "Subject", value: "A question" },
      { name: "Message-ID", value: `<${mail.id}@example.test>` },
    ];
    const payload = { mimeType: "text/plain", body: { data: base64(mail.text) }, headers };
    return Response.json({ id: mail.id, threadId: "mail-thread", labelIds: ["INBOX"], payload });
  }
  return undefined;
}

/** The connections of the joins now open, so a test can end them as fetch does after five minutes without an answer. */
let joins: AbortController[] = [];

let handle: AgentServerHandle;
let client: StudioClient;
let root = "";
beforeAll(async () => {
  const parent = path.join(REPO, ".omega", "channel-tool-wait");
  await mkdir(parent, { recursive: true });
  root = await mkdtemp(path.join(parent, "project-"));
  await writeFile(
    path.join(root, "agent.ts"),
    `import { agent, createOmega, InMemoryTraceSink, tool } from "@omega/core";
const refund = tool({ name: "issue_refund", description: "Refund an order.", annotations: { destructive: true },
  inputSchema: { type: "object", properties: { order: { type: "string" } }, required: ["order"] }, execute: async () => "done" });
export const helper = agent({ id: "helper", name: "Helper", instructions: "Answer briefly.", model: "scripted", memory: false, tools: [refund] });
const scripted = { id: "scripted", supports: ["text", "tools"], generate: async ({ messages }) => {
  const last = messages.at(-1);
  if (last.role === "tool") return { content: "The refund is done." };
  return String(last.content).includes("refund") ? { content: "", toolCalls: [{ id: "call-1", name: "issue_refund", arguments: { order: "A-1" } }] } : { content: "We open at nine." };
} };
export const app = createOmega({ providers: [scripted], agents: [helper], trace: new InMemoryTraceSink() });
`,
  );
  await writeFile(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "channel-tool-wait",
      entries: [{ id: "helper", kind: "agent", module: "./agent.ts", export: "helper" }],
    }),
  );
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" && url.pathname.endsWith("/join")) {
      const connection = new AbortController();
      joins.push(connection);
      const signal = AbortSignal.any([connection.signal, ...(init?.signal ? [init.signal] : [])]);
      return real(input, { ...init, signal });
    }
    if (url.hostname === "127.0.0.1") return real(input, init);
    const answer = await chatService(url, init);
    if (answer === undefined) throw new Error(`unexpected request to ${url.origin}${url.pathname}`);
    return answer;
  });
  const token = mintServeToken();
  const options: AgentServerOptions = {
    projectPath: root,
    port: 0,
    token,
    storePath: path.join(root, "serve.sqlite"),
    env: { PATH: process.env.PATH ?? "", ...env },
    workerExecArgv: [],
    // A policy that lets a chat start and read runs, and not search them.
    auth: {
      "runs:search": ({ principal }) =>
        principal.kind === "channel"
          ? { allow: false, status: 403, reason: "no" }
          : { allow: true },
    },
    slack: {
      ...common,
      teamId: "T1",
      appId: "A1",
      botUserId: "U-bot",
      requireMention: false,
      allowedChannels: ["C1"],
      allowedUsers: ["U1"],
      signingSecretRef: ref("SLACK_SIGNING"),
      botTokenRef: ref("SLACK_BOT"),
    },
    teams: {
      ...common,
      appId: "fixture-app",
      tenantId: "tenant",
      allowedTenants: ["tenant"],
      allowedUsers: ["ada"],
      appPasswordRef: ref("TEAMS_PASSWORD"),
    },
    telegram: {
      ...common,
      allowedChats: ["42", "-100"],
      botTokenRef: ref("TELEGRAM_BOT"),
      secretTokenRef: ref("TELEGRAM_SECRET"),
    },
    whatsapp: {
      ...common,
      phoneNumberId: "123456789",
      allowedNumbers: ["15550001111"],
      verifyTokenRef: ref("WA_VERIFY"),
      appSecretRef: ref("WA_SECRET"),
      accessTokenRef: ref("WA_ACCESS"),
    },
    gmail: {
      ...common,
      address: MAILBOX,
      pushAudience: "https://deployment.example/channels/gmail/helper",
      pushServiceAccount: "push@fixture.iam.gserviceaccount.com",
      allowedSenders: ["ada@example.test"],
      clientIdRef: ref("GMAIL_ID"),
      clientSecretRef: ref("GMAIL_SECRET"),
      refreshTokenRef: ref("GMAIL_REFRESH"),
    },
  };
  handle = await startAgentServer(options);
  client = new StudioClient({ baseUrl: handle.url, token });
}, 120_000);
afterAll(async () => {
  try {
    await handle?.close();
  } finally {
    vi.restoreAllMocks();
    if (root !== "") await rm(root, { recursive: true, force: true });
  }
});
beforeEach(() => {
  shown = [];
  joins = [];
  resetBuckets();
});

/** Sends the last message's request once more, as a chat service does that saw no answer. */
let repeat = async () => {};
const post = async (channel: string, body: unknown, headers: Record<string, string>) => {
  repeat = () => post(channel, body, headers);
  const response = await fetch(`${handle.url}/channels/${channel}/helper`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  expect(response.status).toBe(200);
};
let id = 0;
const telegram = (chat: object) => (text: string) =>
  post(
    "telegram",
    { update_id: ++id, message: { message_id: id, from: { id: 42 }, chat, text } },
    { "x-telegram-bot-api-secret-token": env.TELEGRAM_SECRET },
  );
const channels: Record<string, (text: string) => Promise<void>> = {
  "Telegram, a private chat": telegram({ id: 42, type: "private" }),
  "Telegram, a group": telegram({ id: -100, type: "supergroup" }),
  Slack: (text) => {
    const event = { type: "message", user: "U1", channel: "C1", channel_type: "channel", text };
    const at = { ts: `1700000000.00${++id}`, thread_ts: "1700000000.000" };
    const raw = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      api_app_id: "A1",
      event_id: `Ev${id}`,
      event: { ...event, ...at },
    });
    const time = String(now());
    const mac = createHmac("sha256", env.SLACK_SIGNING).update(`v0:${time}:${raw}`).digest("hex");
    return post("slack", raw, {
      "x-slack-request-timestamp": time,
      "x-slack-signature": `v0=${mac}`,
    });
  },
  Teams: (text) =>
    post(
      "teams",
      {
        type: "message",
        id: `activity-in-${++id}`,
        channelId: "msteams",
        serviceUrl: TEAMS,
        conversation: { id: "conversation", conversationType: "personal", tenantId: "tenant" },
        channelData: { tenant: { id: "tenant" } },
        from: { id: "teams-ada", aadObjectId: "ada" },
        recipient: { id: "28:fixture-app" },
        text,
      },
      {
        authorization: jwt("teams", {
          iss: "https://api.botframework.com",
          aud: "fixture-app",
          nbf: now() - 10,
        }),
      },
    ),
  WhatsApp: (text) => {
    const message = { id: `wa-${++id}`, from: "15550001111", type: "text", text: { body: text } };
    const value = { metadata: { phone_number_id: "123456789" }, messages: [message] };
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value }] }],
    });
    const mac = createHmac("sha256", env.WA_SECRET).update(raw).digest("hex");
    return post("whatsapp", raw, { "x-hub-signature-256": `sha256=${mac}` });
  },
  Gmail: async (text) => {
    const push = () => {
      const data = { emailAddress: MAILBOX, historyId: String(100 + mails.length) };
      return post(
        "gmail",
        {
          message: {
            messageId: `push-${++id}`,
            data: Buffer.from(JSON.stringify(data)).toString("base64"),
          },
        },
        {
          authorization: jwt("gmail", {
            iss: "https://accounts.google.com",
            aud: "https://deployment.example/channels/gmail/helper",
            email: "push@fixture.iam.gserviceaccount.com",
            email_verified: true,
          }),
        },
      );
    };
    if (mails.length === 0) await push(); // The first push only says where the mailbox stands.
    mails.push({ id: `mail-${++id}`, text });
    await push();
  },
};

describe("a tool call that needs approval, asked for from a chat", () => {
  it.each(Object.keys(channels))("%s", { timeout: 60_000 }, async (name) => {
    const say = channels[name]!;
    const saw = (text: string) =>
      vi.waitFor(() => expect(shown.some((row) => row.text.includes(text))).toBe(true), {
        timeout: 20_000,
      });
    await say("Please refund order A-1");
    await saw(CHANNEL_TOOL_WAIT_TEXT);
    const { interrupts } = await listInterrupts(client, { status: "pending" });
    expect(interrupts).toHaveLength(1);
    await repeat();
    // The next message does not wait for the decision.
    await say("When do you open?");
    await saw("We open at nine.");
    expect(shown.some((row) => row.text.includes("The refund is done."))).toBe(false);
    // The wait outlives the connection of its join, and the chat is not told again.
    const open = joins.length;
    for (const connection of joins) connection.abort();
    await vi.waitFor(() => expect(joins.length).toBeGreaterThan(open), { timeout: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await resolveInterrupt(client, interrupts[0]!.id, { decision: "approve" });
    await saw("The refund is done.");
    // Told once, without buttons and without the tool or its input.
    expect(shown.filter((row) => row.text.includes(CHANNEL_TOOL_WAIT_TEXT))).toHaveLength(1);
    expect(shown.filter((row) => row.buttons)).toEqual([]);
    expect(JSON.stringify(shown)).not.toMatch(/issue_refund/);
  });
});

const view = (status: string) => ({ id: "r1", status }) as unknown as StudioRunView;

describe("a channel's join of a run", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  /** A run whose joins and looks the test answers. */
  const fake = (status: string) => {
    const ends: { answer: (run: StudioRunView) => void; fail: (error: Error) => void }[] = [];
    const run = { status, looks: 0, refused: undefined as Error | undefined };
    const decided = vi.fn();
    const closing = new AbortController();
    const upstream = {
      join: () => new Promise<StudioRunView>((answer, fail) => void ends.push({ answer, fail })),
      getRun: async () => {
        run.looks += 1;
        if (run.refused !== undefined) throw run.refused;
        return view(run.status);
      },
    };
    const joined = joinChannelRun(upstream, "r1", closing.signal, decided);
    joined.catch(() => undefined);
    return { run, ends, decided, joined, closing };
  };
  const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const broken = () => new TypeError("fetch failed");

  it("goes on waiting for the decision when the join's connection ends", async () => {
    const { run, ends, decided, joined, closing } = fake("waiting");
    await after(5_000);
    expect(await joined).toBeUndefined();
    for (const wait of [1, 2]) {
      ends.at(-1)!.fail(broken());
      await after(5_000);
      expect([ends.length, decided.mock.calls.length]).toEqual([wait + 1, 0]);
    }
    run.status = "running";
    await after(5_000);
    expect(decided).toHaveBeenCalledTimes(1);
    const { looks } = run;
    await after(60_000);
    expect([run.looks, decided.mock.calls.length]).toEqual([looks, 1]);
    closing.abort();
  });

  it("ends the wait when the run has ended or is gone, and not when a look fails", async () => {
    const ended = fake("waiting");
    await after(5_000);
    ended.run.refused = new StudioClientError(503, "unavailable", "Try again");
    await after(30_000);
    expect(ended.decided).not.toHaveBeenCalled();
    ended.ends[0]!.answer(view("waiting")); // It stopped at an approval step after the decision.
    await after(5_000);
    expect(ended.decided).toHaveBeenCalledTimes(1);
    const gone = fake("waiting");
    await after(5_000);
    gone.run.refused = new StudioClientError(404, "not_found", "No such run");
    gone.ends[0]!.fail(gone.run.refused);
    await after(5_000);
    expect(gone.decided).toHaveBeenCalledTimes(1);
  });

  it("hands on a join that fails before a call waits, and looks no more", async () => {
    const { run, ends, decided, joined } = fake("running");
    await after(5_000);
    ends[0]!.fail(broken());
    await expect(joined).rejects.toThrow("fetch failed");
    const { looks } = run;
    await after(60_000);
    expect([run.looks, ends.length, decided.mock.calls.length]).toEqual([looks, 1, 0]);
  });

  it("does not take an approval step for a tool call", async () => {
    const { ends, joined } = fake("waiting");
    await after(1_100); // The first look has seen it wait; the join answers a moment later.
    ends[0]!.answer(view("waiting"));
    expect(await joined).toEqual(view("waiting"));
  });

  it("says once in the log that it cannot see whether a call waits, and still gives the run", async () => {
    const lines = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { run, ends, joined } = fake("running");
    run.refused = new Error("private");
    await after(60_000);
    expect(lines.mock.calls.map(([line]) => line)).toEqual([
      "omega serve: run r1 could not be read, so its chat is not told if a tool call waits; see omega approvals list\n",
    ]);
    lines.mockRestore();
    ends[0]!.answer(view("succeeded"));
    expect(await joined).toEqual(view("succeeded"));
  });
});

describe("one request held open for a run", () => {
  it("gets the run as it is when a tool call in it still waits, and the ended run otherwise", async () => {
    let end!: (run: StudioRunView) => void;
    const join = () => new Promise<StudioRunView>((resolve) => (end = resolve));
    const waiting = { join, getRun: async () => view("waiting") };
    expect(await joinWithinRequest(waiting, "r1", 20)).toEqual({
      run: view("waiting"),
      held: true,
    });
    // A run that only takes long is joined to its end, and one that ended in time is not read again.
    const long = joinWithinRequest({ join, getRun: async () => view("running") }, "r1", 20);
    setTimeout(() => end(view("succeeded")), 100);
    expect(await long).toEqual({ run: view("succeeded"), held: false });
    const quick = joinWithinRequest(waiting, "r1", 5_000);
    end(view("failed"));
    expect(await quick).toEqual({ run: view("failed"), held: false });
  });
});
