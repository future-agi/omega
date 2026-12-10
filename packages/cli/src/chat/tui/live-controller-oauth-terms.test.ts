import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

/**
 * X03 (FR-01): the live controller's browser login asks the subscription terms on the TUI's card, through
 * the real gate in auth-command.ts, and says "opening your browser" only once they are acknowledged.
 *
 * Local stand-ins only. The OAuth flow (`runOAuthLogin`) is replaced by one that logs its paste-this-URL
 * line, calls the browser opener and stops, so no port is bound and no provider is contacted. The opener
 * the controller passes is a recorder. As a second guard, `open` / `xdg-open` on this process's PATH are
 * recorders too, and the test checks they were never run.
 */

const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize?client_id=stand-in&state=st1";
const openedByController = vi.hoisted(() => [] as string[]);

vi.mock("../../connect/oauth-flow.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../connect/oauth-flow.js")>();
  return {
    ...original,
    runOAuthLogin: vi.fn(async (options: { log?: (line: string) => void; openBrowser?: (url: string) => void | Promise<void> }) => {
      options.log?.(`Opening your browser to authorize. If it doesn't open, paste this URL:\n  ${AUTHORIZE_URL}\n`);
      await options.openBrowser?.(AUTHORIZE_URL);
      throw new original.OAuthError("authorization was not completed (no code).");
    }),
  };
});
vi.mock("../../auth-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auth-command.js")>()),
  defaultOpenBrowser: (url: string) => { openedByController.push(url); },
}));

const { createLiveTuiController } = await import("./live-controller.js");
const { OmegaConnectStore } = await import("../../connect/store.js");

/** The notice the card shows, exactly: one paragraph, no hard line breaks. */
const NOTICE =
  "ChatGPT-subscription login reuses your ChatGPT plan from a third-party tool, which is outside the vendor's " +
  "supported use (a Terms gray area). It can be rate-limited or refused by the vendor. The API-key path has no such risk.";

const savedPath = process.env.PATH;
let stubRoot = "";
let stubLog = "";
beforeAll(() => {
  stubRoot = mkdtempSync(path.join(os.tmpdir(), "omega-terms-browser-"));
  const bin = path.join(stubRoot, "bin");
  mkdirSync(bin);
  stubLog = path.join(stubRoot, "browser.log");
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${stubLog}'\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
});
afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(stubRoot, { recursive: true, force: true });
});

function handlers(messages: TuiMessage[]): TuiEventHandlers {
  return {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
}

const roots: string[] = [];
afterEach(() => {
  openedByController.splice(0);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function startController(): Promise<{ controller: ReturnType<typeof createLiveTuiController>; messages: TuiMessage[]; omegaHome: string }> {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-terms-"));
  roots.push(workspaceRoot);
  const omegaHome = path.join(workspaceRoot, ".home");
  const controller = createLiveTuiController({
    args: ["--model", "echo"],
    workspaceRoot,
    io: { env: { OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv },
  });
  const messages: TuiMessage[] = [];
  await controller.start(handlers(messages));
  return { controller, messages, omegaHome };
}

function texts(messages: readonly TuiMessage[]): string {
  return messages.map((m) => m.text).join("\n");
}

describe("live TUI browser login: the subscription terms card (X03)", () => {
  it("asks on the card with the notice; going back returns declined with one line, relays nothing, opens nothing, stores nothing", async () => {
    const { controller, messages, omegaHome } = await startController();
    const before = messages.length;
    const events: string[] = [];
    const result = await controller.loginOAuth!("openai", {
      confirmTerms: async (request) => { events.push(`card:${request.vendor}:${request.notice}`); return false; },
      onProceed: () => events.push("proceed"),
    });
    expect(result).toEqual({ ok: false, declined: true, reason: "Subscription terms not acknowledged; nothing changed." });
    expect(events).toEqual([`card:openai:${NOTICE}`]);
    expect(messages.slice(before)).toEqual([]);
    expect(openedByController).toEqual([]);
    expect((await new OmegaConnectStore({ dir: omegaHome }).load()).tosAcknowledged).toBe(false);
    controller.stop();
  }, 30_000);

  it("acknowledging on the card: onProceed comes before the flow's lines and the (stand-in) browser step; the acknowledgment is stored", async () => {
    const { controller, messages, omegaHome } = await startController();
    const events: string[] = [];
    const before = messages.length;
    const result = await controller.loginOAuth!("openai", {
      confirmTerms: async () => { events.push("card"); return true; },
      onProceed: () => events.push(`proceed@${messages.length - before}:${openedByController.length}`),
    });
    expect(events).toEqual(["card", "proceed@0:0"]);
    expect(openedByController).toEqual([AUTHORIZE_URL]);
    const relayed = texts(messages.slice(before));
    expect(relayed).toContain("Note: ChatGPT-subscription login is EXPERIMENTAL");
    expect(relayed).toContain(`paste this URL:\n  ${AUTHORIZE_URL}`);
    expect(relayed).not.toMatch(/Re-run interactively|Refusing without acknowledgment/);
    // The stand-in flow stops with no code, so the login itself does not complete.
    expect(result).toMatchObject({ ok: false });
    expect((result as { declined?: boolean }).declined).toBeUndefined();
    expect((await new OmegaConnectStore({ dir: omegaHome }).load()).tosAcknowledged).toBe(true);
    controller.stop();
  }, 30_000);

  it("terms acknowledged earlier: no card, and onProceed still comes before the browser step", async () => {
    const { controller, omegaHome } = await startController();
    await new OmegaConnectStore({ dir: omegaHome }).acknowledgeTos("2026-10-24T00:00:00.000Z");
    const events: string[] = [];
    await controller.loginOAuth!("openai", {
      confirmTerms: async () => { events.push("card"); return true; },
      onProceed: () => events.push(`proceed:${openedByController.length}`),
    });
    expect(events).toEqual(["proceed:0"]);
    expect(openedByController).toEqual([AUTHORIZE_URL]);
    controller.stop();
  }, 30_000);

  it("a caller with no card (no hooks) is declined, never told to re-run interactively", async () => {
    const { controller, messages } = await startController();
    const before = messages.length;
    const result = await controller.loginOAuth!("openai");
    expect(result).toEqual({ ok: false, declined: true, reason: "Subscription terms not acknowledged; nothing changed." });
    expect(texts(messages.slice(before))).not.toMatch(/Re-run interactively|Refusing without acknowledgment/);
    expect(openedByController).toEqual([]);
    controller.stop();
  }, 30_000);

  it("no real opener ran: the PATH browser stand-ins were never called", () => {
    expect(existsSync(stubLog) ? readFileSync(stubLog, "utf8") : "").toBe("");
  });
});
