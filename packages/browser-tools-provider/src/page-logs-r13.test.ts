import { describe, expect, it } from "vitest";

import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS, PageLogs, recordPageConsoleMessage, redactPageLogConsoleRecord } from "./page-logs.js";

/**
 * Round 13: the two edges round 12 left. A bare `Bearer` at the end of a record is a credential word with its value still to
 * come, and the next-record rule holds in the window a person's take-over drops from the log. Every credential-looking value
 * here is made up.
 */
const TOKEN = "Zk9xQ2mW7vB3nR8tY5uP1sD4fG6hJ0aQZ9";

function texts(logs: PageLogs): string[] {
  return logs.console.read(0, 100).entries.map((entry) => entry.value.text);
}

describe("round 13 item 1: a record that ends with a bare Bearer awaits its value", () => {
  it.each([
    "Authorization: Bearer", "Bearer", "bearer ", "BEARER", "Authorization: Bearer ", "request header Authorization: bearer",
    '{"Authorization":"Bearer"}', "Authorization:", "authorization=", "authorization = ", "Proxy-Authorization:", "Bearer:"
  ])("%j awaits a value", (record) => {
    expect(redactPageLogConsoleRecord(record).awaitsValue).toBe(true);
  });

  it.each(["sent Bearer", "He was the flag bearer"])("%j has no header context and does not await a value", (record) => {
    expect(redactPageLogConsoleRecord(record).awaitsValue).toBe(false);
  });

  it.each(["Authorization: Bearer", "Bearer", "BEARER", "Authorization: bearer ", "Authorization:", "authorization="])(
    "withholds the next record of the same level after %j, whatever it says",
    (first) => {
      const logs = new PageLogs();
      recordPageConsoleMessage(logs, "log", first, 1000);
      recordPageConsoleMessage(logs, "log", TOKEN, 1400);
      expect(texts(logs)[1]).toBe("[REDACTED]");
      expect(texts(logs).join("\n")).not.toContain(TOKEN);
    }
  );

  it("withholds only the next record, only of the same level and only inside the window", () => {
    const sameLevelLate = new PageLogs();
    recordPageConsoleMessage(sameLevelLate, "log", "Bearer", 1000);
    recordPageConsoleMessage(sameLevelLate, "log", "later value", 1000 + OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS + 1);
    expect(texts(sameLevelLate)[1]).toBe("later value");

    const otherLevel = new PageLogs();
    recordPageConsoleMessage(otherLevel, "log", "Bearer", 1000);
    recordPageConsoleMessage(otherLevel, "error", "an error", 1100);
    expect(texts(otherLevel)[1]).toBe("an error");

    const second = new PageLogs();
    recordPageConsoleMessage(second, "log", "Bearer", 1000);
    recordPageConsoleMessage(second, "log", TOKEN, 1100);
    recordPageConsoleMessage(second, "log", "plain words", 1200);
    expect(texts(second)).toEqual(["Bearer", "[REDACTED]", "plain words"]);
  });

  it("keeps cutting the token of a Bearer record that holds one", () => {
    expect(redactPageLogConsoleRecord(`Bearer ${TOKEN}`)).toEqual({ text: "Bearer [REDACTED]", awaitsValue: false });
    expect(redactPageLogConsoleRecord(`Authorization: Bearer ${TOKEN}`).text).not.toContain(TOKEN);
  });

  it("a Bearer inside a record, with words after it, awaits nothing", () => {
    expect(redactPageLogConsoleRecord("the Bearer of news").awaitsValue).toBe(false);
    expect(redactPageLogConsoleRecord("hello world").awaitsValue).toBe(false);
    expect(redactPageLogConsoleRecord("Bearers").awaitsValue).toBe(false);
    expect(redactPageLogConsoleRecord("pallbearer").awaitsValue).toBe(false);
  });
});

describe("round 13 item 2: the next-record rule holds across the window a take-over drops from the log", () => {
  type Internals = {
    agentInputLocked: boolean;
    pageLogFence: number;
    pageLogs: WeakMap<object, PageLogs>;
    wirePageLogs(context: unknown): void;
  };

  /** A provider wired to a stand-in context that hands its console listener back, and one stand-in tab. */
  function wired() {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false }) as unknown as Internals;
    const listeners = new Map<string, (event: unknown) => void>();
    provider.wirePageLogs({
      on: (name: string, listener: (event: unknown) => void) => { listeners.set(name, listener); },
      off: () => undefined,
      pages: () => []
    });
    const page = { once: () => undefined };
    const log = (text: string, type = "log") => listeners.get("console")!({ page: () => page, type: () => type, text: () => text });
    const read = (): string[] => provider.pageLogs.get(page)?.console.read(0, 100).entries.map((entry) => entry.value.text) ?? [];
    return { provider, log, read };
  }

  it.each(["password:", "Authorization: Bearer", "Bearer", "Your token is:"])(
    "withholds the first record after the take-over when the page logged %j during it",
    (first) => {
      const { provider, log, read } = wired();
      provider.agentInputLocked = true;
      log(first);
      provider.agentInputLocked = false;
      log(TOKEN);
      expect(read()).toEqual(["[REDACTED]"]);
    }
  );

  it("withholds the first record after the fence when the page logged the name during the fence", () => {
    const { provider, log, read } = wired();
    provider.pageLogFence = 1;
    log("password:");
    provider.pageLogFence = 0;
    log(TOKEN);
    expect(read()).toEqual(["[REDACTED]"]);
  });

  it("shows the record after the window as any other, and the window is the existing 1 second", () => {
    const { provider, log, read } = wired();
    provider.agentInputLocked = true;
    log("password:");
    provider.agentInputLocked = false;
    const waitedOut = performance.now() + OMEGA_BROWSER_CONSOLE_VALUE_WINDOW_MS + 50;
    while (performance.now() < waitedOut) { /* the window passes */ }
    log("plain words");
    expect(read()).toEqual(["plain words"]);
  });

  it("keeps a record the person's window produced out of the log, and shows no record of it in a later read", () => {
    const { provider, log, read } = wired();
    provider.agentInputLocked = true;
    log(`password: ${TOKEN}`);
    log(TOKEN);
    expect(read()).toEqual([]);
    provider.agentInputLocked = false;
    log("after");
    expect(read()).toEqual(["after"]);
    expect(read().join("\n")).not.toContain(TOKEN);
  });

  it("withholds the first record of the same level after the lock, and keeps a record of another level", () => {
    const { provider, log, read } = wired();
    provider.agentInputLocked = true;
    log("password:", "log");
    provider.agentInputLocked = false;
    log("an error", "error");
    log("a log line", "log");
    expect(read()).toEqual(["an error", "[REDACTED]"]);
  });
});
