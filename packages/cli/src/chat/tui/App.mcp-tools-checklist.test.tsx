import { afterEach, describe, expect, it, vi } from "vitest";
import { FORM_QUIET_MS } from "./form-command.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import { MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS } from "./components/McpToolsChecklistOverlay.js";

/** Tests must never read the developer's real home (saved logins reorder the auth menu). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => cleanup());

const STATUS = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("/mcp tools checklist", () => {
  it("a second probe's checklist opens fresh, never armed by keys pressed in the first", async () => {
    const probes = new Map<string, (server: string) => void>();
    const setMcpToolSelection = vi.fn(async () => ({ ok: true, note: "saved" }));
    const controller = {
      start(handlers: TuiEventHandlers) {
        handlers.onStatus({ statusLabel: "ready", busy: false });
      },
      submit: vi.fn(),
      interrupt() {},
      resolveApproval() {},
      stop() {},
      mcpToolSelection: (target: string) =>
        new Promise((resolve) => {
          probes.set(target, (server) =>
            resolve({
              ok: true,
              note: "",
              server,
              items: [{ tool: `${server}_tool`, grade: "read-only", checked: false }],
            }),
          );
        }),
      setMcpToolSelection,
    } as unknown as ChatTuiController;
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("opus"));

    for (const server of ["alpha", "beta"]) {
      stdin.write(`/mcp tools ${server}`);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`/mcp tools ${server}`));
      stdin.write("\r");
      await vi.waitFor(() => expect(probes.has(server)).toBe(true));
      await pause(FORM_QUIET_MS + 50); // what comes together with the command is not used
    }

    probes.get("alpha")!("alpha");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("MCP tools · alpha"));
    await pause(MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS + 50);
    stdin.write("\u001b[B"); // the person arms alpha's checklist

    probes.get("beta")!("beta");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("MCP tools · beta"));
    stdin.write(" ");
    stdin.write("\r");
    await pause(100);
    expect(lastFrame() ?? "").toContain("MCP tools · beta");
    expect(setMcpToolSelection).not.toHaveBeenCalled();
  });

  it("Space and Enter in one read save the row Space just changed", async () => {
    const setMcpToolSelection = vi.fn(async () => ({ ok: true, note: "saved" }));
    const controller = {
      start(handlers: TuiEventHandlers) {
        handlers.onStatus({ statusLabel: "ready", busy: false });
      },
      submit: vi.fn(),
      interrupt() {},
      resolveApproval() {},
      stop() {},
      mcpToolSelection: async (server: string) => ({
        ok: true,
        note: "",
        server,
        items: ["one", "two", "three"].map((tool) => ({ tool, grade: "read-only", checked: true })),
      }),
      setMcpToolSelection,
    } as unknown as ChatTuiController;
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("opus"));
    stdin.write("/mcp tools alpha");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/mcp tools alpha"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("MCP tools · alpha"));
    await pause(MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS + 50);
    stdin.write("\u001b[B"); // arms the checklist, on row two
    await pause(50);
    stdin.write(" \r");
    await vi.waitFor(() => expect(setMcpToolSelection).toHaveBeenCalledTimes(1));
    expect(setMcpToolSelection).toHaveBeenCalledWith("alpha", { disabledTools: ["two"] });
  });
});
