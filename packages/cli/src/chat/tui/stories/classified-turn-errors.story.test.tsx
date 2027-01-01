/**
 * Story: a failed turn lands in the transcript with classified copy — 401, unknown
 * model, sandbox — not the generic "check the connection" tail.
 *
 * Unit tests cover formatTuiTurnError in isolation. This story drives ChatApp so
 * the same strings are what the operator actually reads.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "../App.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { formatTuiTurnError } from "../turn-error-copy.js";
import { formatSlashCommandFailure } from "../slash-failure-copy.js";
import { STORY_STATUS, createScriptedController, settleInkInput } from "./story-helpers.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const SECRET = "sk-ant-story-secret-424242";

async function submitPlain(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  text: string
): Promise<void> {
  stdin.write(text);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(text));
  await settleInkInput();
  stdin.write("\r");
}

describe("story: classified turn errors in the transcript", () => {
  it("a 401 names the credential miss, points at /login, and never uses the generic connection tail", async () => {
    const controller = createScriptedController({
      submit() {
        controller.fire((h) => {
          h.onMessage({
            id: "sys-401",
            role: "system",
            text: formatTuiTurnError(new Error("401 Unauthorized: invalid api key"))
          });
        });
      }
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={100} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    await submitPlain(stdin, lastFrame, "need a real next step");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Type /login"));
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/Stopped {2}The service did not accept your key or sign-in/u);
    expect(frame).toContain("/login");
    expect(frame).not.toContain("Check the connection and configuration");
  });

  it("an unknown model names the miss and points at /model", async () => {
    const controller = createScriptedController({
      submit() {
        controller.fire((h) => {
          h.onMessage({
            id: "sys-model",
            role: "system",
            text: formatTuiTurnError(new Error('Unknown model "gpt-9" for provider "openai"'))
          });
        });
      }
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={100} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    await submitPlain(stdin, lastFrame, "use the missing model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Stopped  That model isn't available"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/model");
    expect(frame).toContain("omega models");
    expect(frame).toContain("gpt-9");
    expect(frame).not.toContain("[TUI-TURN-001]");
  });

  it("a sandbox denial names the block and points at /sandbox", async () => {
    const controller = createScriptedController({
      submit() {
        controller.fire((h) => {
          h.onMessage({
            id: "sys-sandbox",
            role: "system",
            text: formatTuiTurnError(new Error("denied by sandbox: rm is not permitted"))
          });
        });
      }
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={100} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    await submitPlain(stdin, lastFrame, "remove the build dir");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Stopped  The sandbox blocked this action"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/sandbox");
    expect(frame).toContain("/mode");
    expect(frame).toContain("rm is not permitted");
  });

  it("withholds raw turn details before they reach the transcript", async () => {
    const controller = createScriptedController({
      submit() {
        controller.fire((h) => {
          h.onMessage({
            id: "sys-secret",
            role: "system",
            text: formatTuiTurnError(new Error(`upstream refused: Bearer ${SECRET} at /Users/alice/.omega/connect.json`))
          });
        });
      }
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    await submitPlain(stdin, lastFrame, "retry the provider");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Stopped  This message broke off, and Omega does not know why"));
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("Details withheld.");
    expect(frame).not.toContain("upstream refused");
    expect(frame).not.toContain(SECRET);
    expect(frame).not.toContain("/Users/alice/.omega/connect.json");
  });

  it("a slash unknown-model failure uses TUI-COMMAND-001 and the /model fix, not silent (no output)", () => {
    const text = formatSlashCommandFailure("/model gpt-9", new Error("unknown model provider: gpt-9"));
    expect(text).toContain("[TUI-COMMAND-001]");
    expect(text).toContain("unknown model provider: gpt-9");
    expect(text).toContain("/model");
    expect(text).not.toContain("(no output)");
  });
});
