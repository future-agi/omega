import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import {
  createWebSessionLimits,
  WEB_SESSION_IDLE_MS,
  WEB_SESSIONS_MAX,
} from "./web-session-limits.js";

interface Session {
  readonly history: string[];
}

describe("the limits of the chat sessions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const limits = (max = 3) =>
    createWebSessionLimits<Session>(() => ({ history: [] }), { idleMs: 1_000, max });
  const say = (kept: ReturnType<typeof limits>, sessions: Map<string, Session>, id: string) => {
    const { session, release } = kept.use(sessions, id);
    session.history.push(id);
    release();
    return session;
  };

  it("ends a session that nobody used for the idle time, without another request", () => {
    const kept = limits();
    const sessions = new Map<string, Session>();
    say(kept, sessions, "early");
    vi.advanceTimersByTime(600);
    const late = say(kept, sessions, "late");
    vi.advanceTimersByTime(399);
    expect([...sessions.keys()]).toEqual(["early", "late"]);
    vi.advanceTimersByTime(1);
    expect([...sessions.keys()]).toEqual(["late"]);
    // Used again, it stays for the whole time once more, with what was said in it.
    expect(say(kept, sessions, "late")).toBe(late);
    vi.advanceTimersByTime(999);
    expect(sessions.get("late")?.history).toEqual(["late", "late"]);
    vi.advanceTimersByTime(1);
    expect(sessions.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the one used longest ago when there are too many, of whatever login", () => {
    const kept = limits(2);
    const [first, second] = [new Map<string, Session>(), new Map<string, Session>()];
    say(kept, first, "a");
    say(kept, second, "a");
    say(kept, first, "a");
    say(kept, second, "b");
    expect([...first.keys()]).toEqual(["a"]);
    expect([...second.keys()]).toEqual(["b"]);
  });

  it("never ends one that is answering, and catches up when it is done", () => {
    const kept = limits(1);
    const sessions = new Map<string, Session>();
    const long = kept.use(sessions, "long");
    const other = kept.use(sessions, "long");
    long.session.history.push("said");
    say(kept, sessions, "b");
    vi.advanceTimersByTime(5_000);
    expect([...sessions.keys()]).toEqual(["long"]);
    long.release();
    vi.advanceTimersByTime(5_000);
    expect(sessions.get("long")).toBe(other.session);
    other.release();
    vi.advanceTimersByTime(1_000);
    expect(sessions.size).toBe(0);
  });

  it("keeps nothing of a session whose only request failed", () => {
    const kept = limits();
    const sessions = new Map<string, Session>();
    kept.use(sessions, "failed").release();
    expect(sessions.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("evicts cold sessions under heap pressure and keeps active work", () => {
    let high = false;
    const kept = createWebSessionLimits<Session>(() => ({ history: [] }), {
      max: 4,
      heapUsage: () => ({ used_heap_size: high ? 95 : 10, heap_size_limit: 100 }),
    });
    const sessions = new Map<string, Session>();
    say(kept, sessions, "cold");
    const active = kept.use(sessions, "active");
    high = true;
    kept.checkHeap();
    expect(sessions.has("cold")).toBe(false);
    expect(sessions.has("active")).toBe(true);
    active.release();
  });

  it("ends every session when the server stops, also one that is still answering then", () => {
    const kept = limits();
    const sessions = new Map<string, Session>();
    say(kept, sessions, "done");
    const running = kept.use(sessions, "running");
    kept.end();
    expect([...sessions.keys()]).toEqual(["running"]);
    running.session.history.push("late");
    running.release();
    expect(sessions.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the chat sessions of a running omega web", () => {
  let folder: string;
  let handle: WebChatServerHandle;
  /** What the model was sent last. */
  let sent = "";
  let isFailing = false;
  const provider: ModelProvider = {
    id: "quick-fixture",
    supports: ["text"],
    generate: async (request) => {
      sent = JSON.stringify(request.messages);
      if (isFailing) throw new Error("the fixture fails");
      return { content: "Fine." };
    },
  };
  beforeEach(async () => {
    folder = mkdtempSync(path.join(tmpdir(), "omega-web-sessions-"));
    vi.stubEnv("OMEGA_HOME", path.join(folder, "home"));
    isFailing = false;
    handle = await createWebChatServer({ provider, workspace: folder });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await handle.close();
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });
  const say = async (route: string, sessionId: string, message: string): Promise<string> => {
    const answer = await fetch(`${handle.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message, sessionId }),
    });
    return answer.text();
  };

  it.each(["/api/chat", "/api/chat/stream"])(
    "%s goes on with a session until nobody used it for the idle time",
    async (route) => {
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      await say(route, "script", "remember PLUM");
      clock.mockReturnValue(start + WEB_SESSION_IDLE_MS - 1);
      await say(route, "script", "and now?");
      expect(sent).toContain("PLUM");
      clock.mockReturnValue(start + 2 * WEB_SESSION_IDLE_MS);
      await say(route, "another", "hello");
      await say(route, "script", "and now?");
      expect(sent).not.toContain("PLUM");
    },
  );

  it("keeps the newest sessions, and those of failed requests do not count", async () => {
    await say("/api/chat", "first", "remember PLUM");
    await say("/api/chat", "second", "remember PEAR");
    isFailing = true;
    await say("/api/chat", "failed", "hello");
    await say("/api/chat/stream", "failed-too", "hello");
    isFailing = false;
    // With these the first one is one too many.
    const others = Array.from({ length: WEB_SESSIONS_MAX - 1 }, (_, index) => `s${String(index)}`);
    for (const id of others) await say("/api/chat", id, "hello");
    await say("/api/chat", "second", "and now?");
    expect(sent).toContain("PEAR");
    await say("/api/chat", "first", "and now?");
    expect(sent).not.toContain("PLUM");
  }, 60_000);
});
