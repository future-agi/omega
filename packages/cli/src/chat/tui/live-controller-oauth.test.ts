import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

/**
 * The TUI browser login over SSH / in a container: no browser can open, so the ONLY way to finish is
 * the paste-this-URL line the flow prints. The TUI's capture io used to drop it.
 */

const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize?client_id=abc&code_challenge=xyz&state=st1";
let releaseLogin: ((code: number) => void) | undefined;
vi.mock("../../auth-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auth-command.js")>()),
  loginViaOAuth: vi.fn(async (_store: unknown, _vendor: string, io: { stdout: { write(s: string): boolean } }) => {
    io.stdout.write(`Opening your browser to authorize. If it doesn't open, paste this URL:\n  ${AUTHORIZE_URL}\n`);
    return await new Promise<number>((resolve) => { releaseLogin = resolve; });
  }),
}));

const { createLiveTuiController } = await import("./live-controller.js");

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
  releaseLogin?.(1);
  releaseLogin = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("live TUI browser login", () => {
  it("shows the paste-this-URL fallback in the transcript and refuses a second concurrent login", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-oauth-"));
    roots.push(workspaceRoot);
    const controller = createLiveTuiController({
      args: ["--model", "echo"],
      workspaceRoot,
      io: { env: { OMEGA_HOME: path.join(workspaceRoot, ".home") } as NodeJS.ProcessEnv },
    });
    const messages: TuiMessage[] = [];
    await controller.start(handlers(messages));

    const first = controller.loginOAuth!("openai");
    await vi.waitFor(() => expect(messages.map((m) => m.text).join("\n")).toContain(AUTHORIZE_URL));

    const second = await controller.loginOAuth!("openai");
    expect(second).toMatchObject({ ok: false, reason: expect.stringContaining("already waiting") });

    releaseLogin?.(1);
    await first;
    controller.stop();
  }, 30_000);
});
