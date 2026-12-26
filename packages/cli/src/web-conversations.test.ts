import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import { WEB_PICTURE_MAX } from "./web-page-picture.js";
import {
  createWebConversations,
  WEB_CONVERSATIONS_MAX,
  type WebTurnView,
} from "./web-conversations.js";

/** A model whose answers wait until the test gives them. */
function heldModel(): {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
  answer(text: string): Promise<void>;
} {
  const requests: ModelRequest[] = [];
  const waiting: { give(text: string): void }[] = [];
  let hasOne: () => void = () => undefined;
  return {
    requests,
    async answer(text) {
      while (waiting.length === 0) await new Promise<void>((resolve) => (hasOne = resolve));
      waiting.shift()!.give(text);
    },
    provider: {
      id: "held-fixture",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        return await new Promise<ModelResponse>((resolve, reject) => {
          const one = { give: (content: string) => resolve({ content }) };
          waiting.push(one);
          request.signal?.addEventListener("abort", () => {
            if (waiting.includes(one)) waiting.splice(waiting.indexOf(one), 1);
            reject(new Error("the call was ended"));
          });
          hasOne();
        });
      },
    },
  };
}

type Told = {
  readonly turns?: WebTurnView[];
  readonly at?: number;
  readonly turn?: WebTurnView;
  readonly delta?: string;
};

/** One open page: what the server told it so far. */
class Page {
  readonly turns: WebTurnView[] = [];
  readonly told: Told[] = [];
  isOver = false;
  readonly #leave = new AbortController();

  static async open(handle: WebChatServerHandle, id: string): Promise<Page> {
    const page = new Page();
    const response = await fetch(`${handle.url}/api/conversation?id=${id}`, {
      headers: { cookie: handle.cookie },
      signal: page.#leave.signal,
    });
    expect(response.status).toBe(200);
    void page.#read(response).catch(() => (page.isOver = true));
    await page.until(() => page.told.length > 0);
    return page;
  }

  async #read(response: Response): Promise<void> {
    let text = "";
    const decoder = new TextDecoder();
    const reader = response.body!.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      text += decoder.decode(part.value, { stream: true });
      let end = text.indexOf("\n\n");
      for (; end >= 0; end = text.indexOf("\n\n")) {
        const frame = text.slice(0, end);
        text = text.slice(end + 2);
        if (frame.startsWith("data: ")) this.#take(JSON.parse(frame.slice(6)) as Told);
      }
    }
    this.isOver = true;
  }

  #take(told: Told): void {
    this.told.push(told);
    if (told.turns !== undefined) this.turns.splice(0, this.turns.length, ...told.turns);
    else if (told.turn !== undefined) this.turns[told.at!] = told.turn;
    else this.turns[told.at!]!.answer += told.delta ?? "";
  }

  leave(): void {
    this.#leave.abort();
  }

  async until(isSo: () => boolean): Promise<void> {
    for (let i = 0; i < 400 && !isSo(); i += 1) await new Promise((done) => setTimeout(done, 10));
    expect(isSo(), `after waiting: ${JSON.stringify(this.turns)}`).toBe(true);
  }
}

const post = (handle: WebChatServerHandle, route: string, body: unknown): Promise<Response> =>
  fetch(`${handle.url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: handle.cookie },
    body: JSON.stringify(body),
  });

const ID = "web-0123456789abcdef";

describe("the conversations of the omega web page", () => {
  let workspace: string;
  const handles: WebChatServerHandle[] = [];
  const homes: string[] = [];
  const start = async (
    provider: ModelProvider,
    more: { readonly env?: NodeJS.ProcessEnv; readonly toolSelection?: string } = {},
  ): Promise<WebChatServerHandle> => {
    const handle = await createWebChatServer({
      provider,
      workspace,
      toolSelection: "none",
      ...more,
    });
    handles.push(handle);
    return handle;
  };
  const say = async (handle: WebChatServerHandle, message: string, id = ID): Promise<void> => {
    const answer = await post(handle, "/api/conversation", { id, message });
    expect([answer.status, await answer.json()]).toEqual([202, { at: expect.any(Number) }]);
  };

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-web-conversation-"));
  });
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.close();
    for (const folder of [workspace, ...homes.splice(0)])
      rmSync(folder, { recursive: true, force: true });
  });

  it("an answer goes on after the page is closed, and the next page shows all of it", async () => {
    const model = heldModel();
    const handle = await start(model.provider);
    const first = await Page.open(handle, ID);
    expect(first.turns).toEqual([]);
    await say(handle, "what is the capital of France?");
    await first.until(() => first.turns[0]?.state === "running");
    first.leave();
    await first.until(() => first.isOver);

    const second = await Page.open(handle, ID);
    expect(second.turns).toMatchObject([
      { you: "what is the capital of France?", answer: "", state: "running" },
    ]);
    await model.answer("Paris.");
    await second.until(() => second.turns[0]?.state === "done");
    expect(second.turns[0]!.answer).toBe("Paris.");
    expect((await Page.open(handle, ID)).turns).toEqual(second.turns);
  });

  it("two pages on one conversation are told the same; another conversation stays empty", async () => {
    const model = heldModel();
    const handle = await start(model.provider);
    const [one, two, other] = await Promise.all([
      Page.open(handle, ID),
      Page.open(handle, ID),
      Page.open(handle, "web-another-one"),
    ]);
    await say(handle, "hello there");
    await model.answer("Hello.");
    for (const page of [one, two]) await page.until(() => page.turns[0]?.state === "done");
    expect(one.told).toEqual(two.told);
    expect(other.turns).toEqual([]);
    expect(other.told).toHaveLength(1);
  });

  it("the model reads the earlier turns of its own conversation, and only those", async () => {
    const model = heldModel();
    const handle = await start(model.provider);
    const page = await Page.open(handle, ID);
    await say(handle, "my name is Ada");
    await model.answer("Hello Ada.");
    await page.until(() => page.turns[0]?.state === "done");
    await say(handle, "what is my name?");
    await model.answer("Ada.");
    await page.until(() => page.turns[1]?.state === "done");
    const second = JSON.stringify(model.requests.at(-1)!.messages);
    expect(second).toContain("my name is Ada");
    expect(second).toContain("Hello Ada.");
    const other = await Page.open(handle, "web-another-one");
    await say(handle, "what is my name?", "web-another-one");
    await model.answer("I do not know.");
    await other.until(() => other.turns[0]?.state === "done");
    expect(JSON.stringify(model.requests.at(-1)!.messages)).not.toContain("Hello Ada.");
  });

  it("a new login lets the pages of the one before go at once", async () => {
    const handle = await start(heldModel().provider);
    const login = async (url: string): Promise<string> => {
      const answer = await fetch(url, { redirect: "manual" });
      return answer.headers.get("location")!.split("#s=")[1]!;
    };
    const first = await login(handle.launchUrl);
    const follow = await fetch(`${handle.url}/api/conversation?id=${ID}`, {
      headers: { "x-omega-web-session": first },
    });
    expect(follow.status).toBe(200);
    const all = follow.text();
    await login(handle.newLaunchUrl());
    expect(await all).toContain('data: {"turns":[]}');
  });

  it("no other view of the server names a conversation, so that nobody else can open it", async () => {
    const handle = await start({
      id: "quick-fixture",
      supports: ["text"],
      generate: async () => ({ content: "Yes." }),
    });
    const page = await Page.open(handle, ID);
    await say(handle, "my name is Ada");
    await page.until(() => page.turns[0]?.state === "done");
    for (const view of [
      "traces",
      "organs",
      "memory",
      "learning",
      "overview",
      "tools",
      "posture",
      "ship",
      "capabilities",
      "surface-parity",
    ]) {
      const answer = await fetch(`${handle.url}/api/${view}`, {
        headers: { cookie: handle.cookie },
      });
      expect(answer.status, view).toBe(200);
      expect(await answer.text(), view).not.toContain(ID);
    }
  });

  it("an answer that a check refused stays, with what was found, and the model knows it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-web-home-"));
    homes.push(home);
    const env = { ...process.env, OMEGA_HOME: home };
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "ceremony",
      env,
    });
    const requests: ModelRequest[] = [];
    const answers = [
      "The function is done.",
      "The function is done, and its test passes.",
      "A test, as you asked.",
    ];
    const checks = ["VERDICT: WRONG\nFLAW: there is no test for it"];
    let hasWritten = false;
    const handle = await start(
      {
        id: "checked-fixture",
        supports: ["text"],
        async generate(request) {
          const asked = String(
            [...request.messages].reverse().find((message) => message.role === "user")?.content,
          );
          if (request.agent.id === "chat-finding-kind") return { content: "KIND: MISSING" };
          if (asked.includes("VERDICT:")) return { content: checks.shift() ?? "VERDICT: CORRECT" };
          requests.push(request);
          if (hasWritten) return { content: answers.shift()! };
          hasWritten = true;
          return {
            content: "",
            toolCalls: [
              {
                id: "write-1",
                name: "file_write",
                arguments: { path: "add.js", content: "exports.add = (a, b) => a + b;\n" },
              },
            ],
          };
        },
      },
      { env: { ...env, OMEGA_CHAT_VERIFY_RETRIES: "1" }, toolSelection: "file_write" },
    );
    const page = await Page.open(handle, ID);
    await say(handle, "write a function add(a, b) in add.js and a test for it");
    await page.until(() => page.turns[0]?.state === "done");
    // The page heard of both checks while they went on, and that they are over.
    expect(page.told.filter(({ turn }) => turn?.isChecking === true)).toHaveLength(2);
    expect(page.turns[0]).not.toHaveProperty("isChecking");
    expect(page.turns[0]).toMatchObject({
      earlier: [
        {
          answer: "The function is done.",
          note: "A second look sees this differently: there is no test for it.",
        },
      ],
      answer: "The function is done, and its test passes.",
    });
    expect((await Page.open(handle, ID)).turns).toEqual(page.turns);
    await say(handle, "what did you add?");
    await page.until(() => page.turns[1]?.state === "done");
    const later = JSON.stringify(requests.at(-1)!.messages);
    // The page keeps what was found; the model reads that the later answer passed its check instead.
    expect(later).toContain(
      "[Omega went on working after this answer; the later answer was checked and is right]",
    );
    expect(later).not.toContain("[a check found something");
  });

  it("Stop ends the model call; the page and the model keep that it was stopped", async () => {
    const model = heldModel();
    const handle = await start(model.provider);
    const page = await Page.open(handle, ID);
    await say(handle, "write a long story");
    await page.until(() => model.requests.length === 1);
    expect(handle.runningRequests()).toBe(1);
    const busy = await post(handle, "/api/conversation", { id: ID, message: "one more" });
    expect(busy.status).toBe(409);
    expect((await post(handle, "/api/conversation/stop", { id: ID })).status).toBe(202);
    await page.until(() => page.turns[0]?.state === "stopped");
    expect(page.turns[0]!.notes).toEqual(["You stopped this answer."]);
    expect(handle.runningRequests()).toBe(0);
    expect((await Page.open(handle, ID)).turns).toEqual(page.turns);
    await say(handle, "a short one then");
    await model.answer("Once upon a time.");
    await page.until(() => page.turns[1]?.state === "done");
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain(
      "[the person stopped this answer before it was finished]",
    );
  });

  it("says a known failure in the words of the terminal, never as the provider's raw answer", async () => {
    const failing = (message: string): ModelProvider => ({
      id: "failing-fixture",
      supports: ["text"],
      generate: () => Promise.reject(new Error(message)),
    });
    const raw = JSON.stringify({ error: { message: "The model `m-1` was retired.", code: 400 } });
    for (const [message, said] of [
      [`Model provider gateway failed: 400 ${raw}`, "error: The model `m-1` was retired."],
      [
        "Provider m-1 does not support required modalities: image",
        "error: This model takes no pictures, so the message was not sent.",
      ],
      ["something else", "error: something else"],
    ] as const) {
      const handle = await start(failing(message));
      const page = await Page.open(handle, ID);
      await say(handle, "hello");
      await page.until(() => page.turns[0]?.state === "failed");
      expect(page.turns[0]!.notes, message).toEqual([said]);
    }
  });

  it("a failed turn says why, and the conversation goes on", async () => {
    let calls = 0;
    const handle = await start({
      id: "failing-fixture",
      supports: ["text"],
      async generate() {
        calls += 1;
        if (calls === 1) throw new Error("no such model");
        return { content: "Here again." };
      },
    });
    const page = await Page.open(handle, ID);
    await say(handle, "hello");
    await page.until(() => page.turns[0]?.state === "failed");
    expect(page.turns[0]!.notes.join()).toContain("no such model");
    await say(handle, "hello again");
    await page.until(() => page.turns[1]?.state === "done");
    expect(page.turns[1]!.answer).toBe("Here again.");
  });

  it("a stopping server ends the answer, tells the open pages and closes", async () => {
    const model = heldModel();
    const handle = await start(model.provider);
    const [page, idle] = [await Page.open(handle, ID), await Page.open(handle, "web-another-one")];
    await say(handle, "hello there");
    await page.until(() => model.requests.length === 1);
    expect(await handle.close()).toBe(1);
    await page.until(() => page.isOver);
    await idle.until(() => idle.isOver);
    expect(page.turns).toMatchObject([
      { state: "failed", notes: ["omega web is stopping, so this request was cancelled"] },
    ]);
  });

  it("a stop with time to finish lets the answer end", async () => {
    const model = heldModel();
    const handle = await start(model.provider);
    const page = await Page.open(handle, ID);
    await say(handle, "hello there");
    await page.until(() => model.requests.length === 1);
    const closed = handle.close(5_000);
    await model.answer("Just in time.");
    expect(await closed).toBe(0);
    await page.until(() => page.isOver);
    expect(page.turns).toMatchObject([{ state: "done", answer: "Just in time." }]);
  });

  it("an open page is let go when its login ends", async () => {
    let isSignedIn = true;
    const conversations = createWebConversations({
      run: async () => ({ answer: "", notes: [] }),
      work: () => ({ signal: new AbortController().signal, end: () => undefined }),
      failure: String,
      isSignedIn: () => isSignedIn,
      loginOf: () => ({ nameOf: (id) => id }),
      pingMs: 20,
    });
    const server = createServer((req, res) => {
      conversations.answer(req, new URL(req.url!, "http://127.0.0.1"), res);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${String(port)}/api/conversation?id=${ID}`);
      let isOver = false;
      const all = response.text().then((text) => {
        isOver = true;
        return text;
      });
      await new Promise((done) => setTimeout(done, 100));
      expect(isOver).toBe(false);
      isSignedIn = false;
      expect(await all).toContain('data: {"turns":[]}');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("refuses what is no message, no conversation and too long, and never lists a conversation", async () => {
    const handle = await start(heldModel().provider);
    const refused = async (route: string, body: unknown): Promise<number> => {
      const answer = await post(handle, route, body);
      await answer.text();
      return answer.status;
    };
    expect(await refused("/api/conversation", { id: ID, message: "  " })).toBe(400);
    expect(await refused("/api/conversation", { id: "short", message: "hi" })).toBe(400);
    expect(await refused("/api/conversation", { id: "web-<script>-x", message: "hi" })).toBe(400);
    expect(await refused("/api/conversation", ["hi"])).toBe(400);
    expect(await refused("/api/conversation", { id: ID, message: "é".repeat(200_001) })).toBe(413);
    const image = `data:image/png;base64,${"A".repeat(WEB_PICTURE_MAX)}`;
    expect(await refused("/api/conversation", { id: ID, message: "look", image })).toBe(413);
    for (const query of ["", "?id=", "?id=../traces"]) {
      const answer = await fetch(`${handle.url}/api/conversation${query}`, {
        headers: { cookie: handle.cookie },
      });
      await answer.text();
      expect(answer.status, query).toBe(400);
    }
  });

  it("takes the picture of a phone, and the model gets it as it was sent", async () => {
    const model = heldModel();
    const handle = await start({ ...model.provider, supports: ["text", "image"] });
    const page = await Page.open(handle, ID);
    const data = "A".repeat(1_500_000);
    const image = `data:image/jpeg;base64,${data}`;
    expect(
      (await post(handle, "/api/conversation", { id: ID, message: "what is on it?", image }))
        .status,
    ).toBe(202);
    await model.answer("A cat.");
    await page.until(() => page.turns[0]?.state === "done");
    expect(page.turns).toMatchObject([{ you: "what is on it?", hasImage: true, answer: "A cat." }]);
    expect(JSON.stringify(model.requests[0]!.messages)).toContain(data);
    // The page is told that there was one, and not sent it back.
    expect(JSON.stringify(page.told).length).toBeLessThan(5_000);
  });

  it("drops the conversation nobody looked at for longest, and none that is open", async () => {
    const handle = await start({
      id: "quick-fixture",
      supports: ["text"],
      generate: async () => ({ content: "Yes." }),
    });
    const open = await Page.open(handle, "web-stays-open");
    for (const id of ["web-stays-open", "web-is-dropped"]) await say(handle, "hello", id);
    await open.until(() => open.turns[0]?.state === "done");
    for (let i = 0; i < WEB_CONVERSATIONS_MAX; i += 1)
      (await Page.open(handle, `web-filler-${String(i)}`)).leave();
    expect((await Page.open(handle, "web-stays-open")).turns).toHaveLength(1);
    expect((await Page.open(handle, "web-is-dropped")).turns).toEqual([]);
  });
});
