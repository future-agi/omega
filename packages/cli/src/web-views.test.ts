import type { ModelProvider } from "@omega/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

describe("two logins of one omega web, one after the other", () => {
  let folder: string;
  let handle: WebChatServerHandle | undefined;
  /** Everything the model was sent, request by request. */
  const sent: string[] = [];
  const provider: ModelProvider = {
    id: "quick-fixture",
    supports: ["text"],
    generate: async (request) => {
      sent.push(JSON.stringify(request.messages));
      return { content: `Answer ${String(sent.length)}.` };
    },
  };
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "omega-web-views-"));
    sent.length = 0;
  });
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    rmSync(folder, { recursive: true, force: true });
  });

  /** Opens an address, and calls with the login that it gives. */
  const login = async (address: string, before?: string) => {
    const opened = await fetch(address, { redirect: "manual" });
    const key = /#s=(.+)$/.exec(opened.headers.get("location") ?? "")![1]!;
    const headers = {
      "content-type": "application/json",
      "x-omega-web-session": key,
      ...(before === undefined ? {} : { "x-omega-web-before": before }),
    };
    const post = async (route: string, body: object): Promise<string> => {
      const answer = await fetch(`${handle!.url}${route}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      return answer.text();
    };
    /** What the page of this login is shown when it opens the conversation. */
    const read = async (id: string): Promise<string> => {
      const stop = new AbortController();
      const answer = await fetch(`${handle!.url}/api/conversation?id=${id}`, {
        headers,
        signal: stop.signal,
      });
      const { value } = await answer.body!.getReader().read();
      stop.abort();
      return new TextDecoder().decode(value);
    };
    const view = async (name: string): Promise<string> =>
      (await fetch(`${handle!.url}/api/${name}`, { headers })).text();
    return { key, post, read, view };
  };
  const start = async (): Promise<WebChatServerHandle> =>
    (handle = await createWebChatServer({ provider, workspace: folder }));

  it("the model of the second is sent nothing of the first, whatever session a script names", async () => {
    const { launchUrl, newLaunchUrl } = await start();
    const first = await login(launchUrl);
    await first.post("/api/chat", { message: "remember PLUM-W" });
    await first.post("/api/chat", { message: "remember PLUM-N", sessionId: "nightly" });
    await first.post("/api/eval", { cases: [{ input: "remember PLUM-E" }] });
    sent.length = 0;
    // One login finds its own words again, as before.
    await first.post("/api/chat/stream", { message: "and now?" });
    expect(sent.join()).toContain("PLUM-W");
    expect(sent.join()).not.toContain("PLUM-N");

    const second = await login(newLaunchUrl());
    sent.length = 0;
    await second.post("/api/chat", { message: "what do you know?" });
    await second.post("/api/chat/stream", { message: "what do you know?", sessionId: "nightly" });
    await second.post("/api/eval", { cases: [{ input: "what do you know?" }] });
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(sent.join()).not.toContain("PLUM");
    for (const name of ["traces", "memory", "learning", "overview", "organs"])
      expect(await second.view(name), name).not.toMatch(/PLUM|omega-web-login/);
    expect(await second.view("memory")).toContain("what do you know?");
    // The ids stand there as the caller sent them.
    expect(await second.view("traces")).toContain('"sessionId":"nightly"');
  });

  it("the number of a conversation opens it for its own login only", async () => {
    const { launchUrl, newLaunchUrl } = await start();
    const id = "web-1234567890";
    const first = await login(launchUrl);
    await first.post("/api/conversation", { id, message: "remember PLUM-P" });
    while (!(await first.read(id)).includes("Answer 1."))
      await new Promise((done) => setTimeout(done, 5));

    const second = await login(newLaunchUrl());
    expect(await second.read(id)).toBe('data: {"turns":[]}\n\n');
    sent.length = 0;
    await second.post("/api/conversation", { id, message: "go on" });
    while (!(await second.read(id)).includes("Answer 1."))
      await new Promise((done) => setTimeout(done, 5));
    expect(sent.join()).not.toContain("PLUM-P");

    // The browser of the first person goes on where it was, with both of its keys.
    const again = await login(newLaunchUrl(), first.key);
    expect(await again.read(id)).toContain("PLUM-P");
    expect(await again.read(id)).not.toContain("go on");
  });
});
