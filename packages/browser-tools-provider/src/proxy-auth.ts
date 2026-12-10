import type { Browser, BrowserContext, CDPSession, Page } from "playwright";

/** Split an HTTP(S) proxy URL into a credential-free server and decoded userinfo; errors never quote input. */
export function parseProxyUrl(value: string): { server: string; username?: string; password?: string } {
  try {
    if (!/^https?:\/\//iu.test(value.trim())) throw new Error();
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) throw new Error();
    const server = `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    return { server, ...(url.username || url.password ? {
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password)
    } : {}) };
  } catch {
    throw new Error("Invalid HTTP(S) proxy URL");
  }
}

/**
 * Authenticate Chromium proxy challenges through CDP only, never origin challenges. Requires a fresh browser
 * with a fresh userDataDir, before any navigation; callers must await attachment before navigating or creating workers.
 * Existing workers or page URLs other than about:blank/empty are refused. Browser-scoped Fetch covers workers and
 * new targets created after attachment while page sessions are installed. Page/context close events release sessions;
 * only context discovery needs polling because Playwright has no public browser context-created event.
 */
export async function attachProxyAuth(browser: Browser, credentials: { username: string; password: string }): Promise<{ detach(): Promise<void> }> {
  const { username, password } = credentials;
  const contexts = new Map<BrowserContext, { close(): void; pages: Map<Page, () => Promise<void>> }>();
  const pages = new WeakSet<Page>();
  const pending = new Set<Promise<void>>();
  const sessions = new Set<() => Promise<void>>();
  let stopped = false, detaching: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  // Protocol errors can echo the command payload. Never propagate, log or retain their cause.
  async function ignore(operation: () => Promise<unknown>): Promise<void> {
    try { await operation(); } catch { /* Closed targets and rejected commands carry no public diagnostics. */ }
  }
  const disconnected = () => { void detach(); };
  function detach(): Promise<void> {
    if (detaching) return detaching;
    stopped = true;
    if (timer !== undefined) { clearInterval(timer); timer = undefined; }
    browser.off("disconnected", disconnected);
    for (const context of contexts.values()) context.close();
    detaching = (async () => {
      await Promise.allSettled([...pending]);
      await Promise.all([...sessions].map((release) => release()));
    })();
    return detaching;
  }
  async function install(session: CDPSession, context?: BrowserContext, page?: Page): Promise<void> {
    const owner = context && contexts.get(context);
    if (stopped || (page && (page.isClosed() || !owner))) { await ignore(() => session.detach()); return; }
    let live = true, releasing: Promise<void> | undefined;
    const attempts = new Map<string, number>();
    const auth = (event: { requestId: string; authChallenge: { source?: string } }) => {
      if (stopped || !live) return;
      const proxy = event.authChallenge.source === "Proxy";
      const count = proxy ? Math.min((attempts.get(event.requestId) ?? 0) + 1, 4) : 0;
      if (proxy) attempts.set(event.requestId, count);
      const authChallengeResponse = proxy && count <= 3
        ? { response: "ProvideCredentials" as const, username, password }
        : { response: "CancelAuth" as const };
      void ignore(() => session.send("Fetch.continueWithAuth", { requestId: event.requestId, authChallengeResponse }));
    };
    const paused = (event: { requestId: string }) => {
      if (!stopped && live) void ignore(() => session.send("Fetch.continueRequest", { requestId: event.requestId }));
    };
    const closed = () => { void release(); };
    const release = (): Promise<void> => {
      if (releasing) return releasing;
      live = false;
      attempts.clear();
      session.off("Fetch.authRequired", auth);
      session.off("Fetch.requestPaused", paused);
      if (page) { page.off("close", closed); owner?.pages.delete(page); }
      releasing = (async () => {
        await ignore(() => session.send("Fetch.disable"));
        await ignore(() => session.detach());
        sessions.delete(release);
      })();
      return releasing;
    };
    sessions.add(release);
    if (page) { owner?.pages.set(page, release); page.on("close", closed); }
    session.on("Fetch.authRequired", auth);
    session.on("Fetch.requestPaused", paused);
    try {
      await session.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] });
    } catch {
      await release();
      throw new Error("Could not attach proxy authentication");
    }
  }
  function attachPage(context: BrowserContext, page: Page): Promise<void> {
    if (stopped || pages.has(page) || page.isClosed()) return Promise.resolve();
    pages.add(page);
    const task = (async () => {
      try { await install(await context.newCDPSession(page), context, page); }
      catch {
        if (!stopped && !page.isClosed() && contexts.has(context)) throw new Error("Could not attach proxy authentication");
      }
    })();
    pending.add(task);
    void task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  }
  function scan(): Promise<void>[] {
    if (stopped) return [];
    const tasks: Promise<void>[] = [];
    for (const context of browser.contexts()) {
      if (contexts.has(context)) continue;
      const releases = new Map<Page, () => Promise<void>>();
      const page = (next: Page) => { void ignore(() => attachPage(context, next)); };
      const close = () => {
        context.off("page", page);
        context.off("close", close);
        contexts.delete(context);
        for (const release of releases.values()) void release();
      };
      contexts.set(context, { close, pages: releases });
      context.on("page", page);
      context.on("close", close);
      tasks.push(...context.pages().map((page) => attachPage(context, page)));
    }
    return tasks;
  }
  try {
    browser.on("disconnected", disconnected);
    const session = await browser.newBrowserCDPSession();
    try {
      const { targetInfos } = await session.send("Target.getTargets");
      if (targetInfos.some(({ type, url }) => ["worker", "shared_worker", "service_worker"].includes(type)
        || (type === "page" && url !== "about:blank" && url !== ""))) throw new Error();
    } catch {
      await ignore(() => session.detach());
      throw new Error();
    }
    await install(session);
    await Promise.all(scan());
    if (stopped) throw new Error();
    timer = setInterval(() => { void ignore(async () => { await Promise.all(scan()); }); }, 100);
    timer.unref();
    return { detach };
  } catch {
    await detach();
    throw new Error("Could not attach proxy authentication");
  }
}
