/**
 * What one read of the keyboard holds is done in the order it was typed. A busy screen reads several keys at once,
 * so a permission command must be in force before the key behind its Enter is looked at. And a command that answers
 * by itself shows the answer: the model gets no message the user did not write.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitAndSignSkill, installSkill } from "../skills-registry.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  collector,
  createGitTestWorkspace,
  createPressureController,
  lastUserText,
  runSettleCleanups,
  type SettleCollector,
} from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Tests must never read the developer's real home (saved logins reorder the auth menu). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => {
  cleanup();
  await runSettleCleanups();
});

const STATUS = {
  model: "fixture",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;
const ENTER = "\r";
const SHIFT_TAB = "\u001B[Z";

/** The App on a session that is ready, with every frame and message recorded. */
async function readyApp() {
  const { controller, provider } = await createPressureController({ autoFold: false });
  const recorded: { c?: SettleCollector } = {};
  const wrapped = Object.create(controller) as ChatTuiController;
  (wrapped as { start: ChatTuiController["start"] }).start = (handlers: TuiEventHandlers) => {
    recorded.c = collector(handlers);
    return controller.start(recorded.c.handlers);
  };
  const ui = render(<ChatApp controller={wrapped} initialStatus={STATUS} columns={120} />);
  await vi.waitFor(
    () => expect(recorded.c?.status.some((status) => status.sessionReady === true)).toBe(true),
    { timeout: 30_000 },
  );
  const c = recorded.c!;
  const type = async (line: string): Promise<void> => {
    ui.stdin.write(line);
    await vi.waitFor(() => expect(ui.lastFrame() ?? "").toContain(line), { timeout: 10_000 });
  };
  const answered = async (from: number): Promise<string[]> => {
    await vi.waitFor(
      () => {
        expect(c.messages.slice(from).some((message) => message.role === "system")).toBe(true);
        expect(c.status.at(-1)?.busy ?? false).toBe(false);
      },
      { timeout: 30_000 },
    );
    return c.messages.slice(from).map((message) => message.text);
  };
  return { ui, controller, provider, c, type, answered };
}

describe("Enter on a permission command and the key behind it, read together", () => {
  it.each([
    ["default", "/permission-profile use full-access"],
    ["full-access", "/permission-profile use readonly"],
    ["plan", "/PERM-PROFILE full-access"],
  ] as const)(
    "from %s, %s and Shift+Tab end where they end with a pause between",
    async (mode, line) => {
      const ends: (string | undefined)[] = [];
      for (const together of [false, true]) {
        const { ui, controller, c, type, answered } = await readyApp();
        controller.setPermissionMode!(mode);
        await type(line);
        const from = c.messages.length;
        if (together) {
          ui.stdin.write(`${ENTER}${SHIFT_TAB}`);
        } else {
          ui.stdin.write(ENTER);
          await answered(from);
          ui.stdin.write(SHIFT_TAB);
        }
        await answered(from);
        // Nothing that ends later may replace the mode the key chose.
        await new Promise((resolve) => setTimeout(resolve, 100));
        ends.push(controller.permissionMode!());
        ui.unmount();
      }
      expect(ends[1]).toBe(ends[0]);
      expect(ends[0]).not.toBe("full-access");
    },
    120_000,
  );
});

describe("a command that answers by itself", () => {
  it.each([
    ["/apex status", /^Apex mode is/u],
    ["/apex status --json", /"apex":/u],
    ["/advisor status", /^advisor: /u],
    ["/undo list", /^undo: no shadow checkpoints recorded/u],
    ["/undo no-such-checkpoint", /^undo: no shadow checkpoint available/u],
  ])(
    "%s shows its answer and sends the model nothing",
    async (line, answer) => {
      const { controller, provider } = await createPressureController({ autoFold: false });
      const c = collector();
      await controller.start(c.handlers);
      const from = c.messages.length;
      controller.dispatchSlash!(line);
      await vi.waitFor(
        () =>
          expect(c.messages.slice(from).map((message) => message.text.trim())).toContainEqual(
            expect.stringMatching(answer),
          ),
        { timeout: 30_000 },
      );
      await vi.waitFor(() => expect(c.status.at(-1)?.busy).toBe(false), { timeout: 10_000 });
      // A real message right behind it is the first thing the model gets.
      controller.submit("a real question");
      await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), {
        timeout: 30_000,
      });
      expect(lastUserText(provider.requests[0]!)).toBe("a real question");
    },
    90_000,
  );

  it.each(["/undo --force --json", "/undo  --json", "/undo \t --force --json"])(
    "%j takes back the last edit, not a checkpoint",
    async (line) => {
      const { controller } = await createPressureController({ autoFold: false });
      const c = collector();
      await controller.start(c.handlers);
      const from = c.messages.length;
      controller.dispatchSlash!(line);
      await vi.waitFor(() => expect(c.messages.length).toBeGreaterThan(from), { timeout: 30_000 });
      const said = c.messages
        .slice(from)
        .map((message) => message.text)
        .join("\n");
      expect(said).toContain("omega-chat-edit-history");
      expect(said).not.toContain("checkpoint");
    },
    60_000,
  );
});

it("a person's own /advisor skill runs as it did before there was a built-in, which answers to /omega:advisor", async () => {
  const workspaceRoot = await createGitTestWorkspace("omega-tui-own-");
  const { controller, provider } = await createPressureController({
    autoFold: false,
    trusted: true,
    workspaceRoot,
  });
  const signed = admitAndSignSkill(
    {
      name: "advisor",
      version: "1.0.0",
      description: "My own",
      instructions: "Say hello.",
      tools: [],
    },
    undefined,
  );
  if (!signed.ok) throw new Error(signed.blockedReason);
  installSkill({ workspaceRoot, sessionId: "fixture", artifact: signed.artifact });
  const c = collector();
  await controller.start(c.handlers);
  const from = c.messages.length;
  controller.dispatchSlash!("/omega:advisor status");
  await vi.waitFor(
    () =>
      expect(c.messages.slice(from).map((message) => message.text)).toContainEqual(
        expect.stringMatching(/^advisor: /u),
      ),
    { timeout: 30_000 },
  );
  expect(provider.requests).toEqual([]);
  controller.dispatchSlash!("/advisor about this");
  await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 30_000 });
  expect(lastUserText(provider.requests[0]!)).toBe("Say hello.\n\nabout this");
}, 90_000);
