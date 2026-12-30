import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, SandboxCommandInspection, ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebApprovalHandler, createWebApprovalQueue } from "./web-approval-gate.js";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

interface Ask {
  readonly id: string;
  readonly toolName: string;
  readonly call: string;
  readonly reason: string;
}

const CONVERSATION = "conversation-1";

describe("what needs a yes on the omega web page", () => {
  let folder: string;
  let handle: WebChatServerHandle;
  let command = "";
  /** What the model was sent after the call. */
  let told = "";
  let hasCalled = false;
  /** The model asks for the call once more after the first answer. */
  let callsAgain = false;
  const provider: ModelProvider = {
    id: "asks-fixture",
    supports: ["text"],
    generate: async (request) => {
      if (!hasCalled) {
        hasCalled = true;
        return {
          content: "",
          toolCalls: [{ id: "call-1", name: "shell" as never, arguments: { command } }],
        };
      }
      if (callsAgain) {
        callsAgain = false;
        return {
          content: "",
          toolCalls: [{ id: "call-2", name: "shell" as never, arguments: { command } }],
        };
      }
      told = JSON.stringify(request.messages);
      return { content: "Finished." };
    },
  };

  beforeEach(async () => {
    folder = mkdtempSync(path.join(tmpdir(), "omega-web-asks-"));
    vi.stubEnv("OMEGA_HOME", path.join(folder, "home"));
    command = "eval echo asked-$((40+2))";
    told = "";
    hasCalled = false;
    callsAgain = false;
    handle = await createWebChatServer({ provider, workspace: folder });
  });
  afterEach(async () => {
    await handle.close(0);
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });

  const login = async (address: string): Promise<string> => {
    const answer = await fetch(address, { redirect: "manual" });
    return (answer.headers.get("location") ?? "").split("#s=")[1] ?? "";
  };
  const call = (route: string, key: string | undefined, body?: object): Promise<Response> =>
    fetch(`${handle.url}${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        ...(key === undefined ? { cookie: handle.cookie } : { "x-omega-web-session": key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const asksOf = async (key?: string): Promise<readonly Ask[]> =>
    ((await (await call("/api/web-asks", key)).json()) as { asks: readonly Ask[] }).asks;
  const askOnPage = async (key?: string): Promise<Ask> => {
    await call("/api/conversation", key, { id: CONVERSATION, message: "go" });
    return vi.waitFor(async () => {
      const [ask] = await asksOf(key);
      if (ask === undefined) throw new Error("no question yet");
      return ask;
    }, 10_000);
  };

  it("shows the whole call, and runs it after a yes", async () => {
    const ask = await askOnPage();
    expect(ask).toMatchObject({ toolName: "shell", call: command });
    expect(told).toBe("");
    const yes = await call("/api/web-yes", undefined, { id: ask.id, approved: true });
    expect(yes.status).toBe(202);
    await vi.waitFor(() => expect(told).toContain("asked-42"), 10_000);
    expect(await asksOf()).toEqual([]);
    const again = await call("/api/web-yes", undefined, { id: ask.id, approved: true });
    expect(again.status).toBe(404);
  });

  it("does not run it after a no, and the model hears who said so", async () => {
    const ask = await askOnPage();
    await call("/api/web-yes", undefined, { id: ask.id, approved: false });
    await vi.waitFor(() => expect(told).toContain("The person said no"), 10_000);
    expect(told).not.toContain("asked-42");
  });

  it("takes only a true `approved` for a yes", async () => {
    const ask = await askOnPage();
    await call("/api/web-yes", undefined, { id: ask.id, approved: "true" });
    await vi.waitFor(() => expect(told).toContain("The person said no"), 10_000);
  });

  it.each(["/api/chat", "/api/chat/stream"])(
    "refuses at once for a script on %s",
    async (route) => {
      const answer = await call(route, undefined, { message: "go", sessionId: "script" });
      expect(await answer.text()).toContain("Finished.");
      expect(told).toContain("non-interactive");
    },
  );

  it("neither shows nor answers a question of another login", async () => {
    const first = await login(handle.launchUrl);
    const ask = await askOnPage(first);
    const second = await login(handle.newLaunchUrl());
    expect(await asksOf(second)).toEqual([]);
    const yes = await call("/api/web-yes", second, { id: ask.id, approved: true });
    expect(yes.status).toBe(404);
    await vi.waitFor(() => expect(told).toContain("The login ended"), 10_000);
    expect(told).not.toContain("asked-42");
  });

  it("puts no further question to a login that was replaced, so its turn ends", async () => {
    callsAgain = true;
    const first = await login(handle.launchUrl);
    await askOnPage(first);
    await login(handle.newLaunchUrl());
    await vi.waitFor(() => expect(told).toContain("non-interactive"), 10_000);
    expect(told).toContain("The login ended");
    expect(told).not.toContain("asked-42");
  });

  it("leaves an open question alone when the first login is made", async () => {
    const ask = await askOnPage();
    await login(handle.launchUrl);
    expect(await asksOf()).toEqual([ask]);
    expect(told).toBe("");
  });

  it("takes the question back when the person stops the turn", async () => {
    await askOnPage();
    await call("/api/conversation/stop", undefined, { id: CONVERSATION });
    await vi.waitFor(async () => expect(await asksOf()).toEqual([]), 10_000);
    expect(told).toBe("");
  });

  it("does not ask about a call that hides characters", async () => {
    command = "eval echo \u202eno";
    await call("/api/conversation", undefined, { id: CONVERSATION, message: "go" });
    await vi.waitFor(() => expect(told).toContain("non-interactive"), 10_000);
    expect(await asksOf()).toEqual([]);
  });

  it("says in words why it asks", async () => {
    const { reason } = await askOnPage();
    expect(reason).toContain("this directory is running REDUCED");
    expect(reason).not.toContain("non-interactive");
  });

  it("does not ask about a command that the sandbox refuses, also in a folder that is not trusted", async () => {
    command = "cat .env";
    await call("/api/conversation", undefined, { id: CONVERSATION, message: "go" });
    await vi.waitFor(() => expect(told).toContain("forbids command referencing"), 10_000);
    expect(told).toContain("rejected");
    expect(await asksOf()).toEqual([]);
  });
});

describe("the look before the page asks", () => {
  /** The handler with a page where the person says yes to everything, and what the person was told. */
  const answer = async (toolName: string, trusted: boolean, found: SandboxCommandInspection) => {
    const whys: string[] = [];
    const queue = {
      ...createWebApprovalQueue(),
      canAsk: () => true,
      ask: async (_: ToolApprovalRequest, why: string) => {
        whys.push(why);
        return { approved: true, reason: "yes" };
      },
    };
    const handler = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => trusted,
      inspect: async () => found,
      approvalQueue: queue,
    });
    const request = { id: "1", callId: "1", toolName, arguments: { command: "show it" } };
    const decision = await handler({
      ...request,
      reason: "asks",
    } as unknown as ToolApprovalRequest);
    return { approved: decision.approved, whys };
  };

  it.each(["shop_run", "shop-non-interactive"])(
    "keeps a refusal of the sandbox for the tool %s",
    async (toolName) => {
      const found = { refusal: "it names a protected file", unresolved: [] };
      for (const trusted of [true, false])
        expect(await answer(toolName, trusted, found as never)).toEqual({
          approved: false,
          whys: [],
        });
    },
  );

  it("tells the person which protected file the command names", async () => {
    const entry = {
      factor: "unresolvable_path_shape",
      detail: "it may be read",
      path: "keys/a.pem",
    };
    const found = { unresolved: [entry] };
    for (const trusted of [true, false])
      expect((await answer("shop_run", trusted, found as never)).whys).toEqual([
        "keys/a.pem is protected: it may be read",
      ]);
  });
});
