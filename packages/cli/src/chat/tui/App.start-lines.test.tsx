/** What a start says once: that the month of the plan is nearly used up. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createScriptedController } from "./stories/story-helpers.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const STATUS = {
  model: "sim-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
} satisfies TuiStatus;

const folders: string[] = [];
afterEach(() => {
  cleanup();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function home(): string {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-start-lines-"));
  folders.push(folder);
  mkdirSync(path.join(folder, "work"));
  return folder;
}

/** A start in that home, up to its first line about what Omega may do. */
async function start(folder: string, status: Partial<TuiStatus> = {}) {
  let handlers: TuiEventHandlers | undefined;
  const controller = createScriptedController({});
  const begin = controller.start.bind(controller);
  controller.start = (given) => {
    handlers = given;
    return begin(given);
  };
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={{ ...STATUS, ...status }}
      columns={140}
      rows={30}
      workspaceRoot={path.join(folder, "work")}
      env={{ HOME: folder, OMEGA_HOME: folder }}
    />,
  );
  const frame = (): string => app.lastFrame() ?? "";
  await vi.waitFor(() => expect(handlers).toBeDefined());
  handlers!.onMessage({
    id: "start-safety-1",
    role: "system",
    text: "It asks before it changes anything.",
  });
  await vi.waitFor(() => expect(frame()).toContain("It asks before it changes anything."));
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { frame };
}

describe("a plan whose month is nearly used up", () => {
  const gateway = (monthlyQuotaWarning: boolean): Partial<TuiStatus> => ({
    gateway: {
      authenticated: true,
      monthlyLimitUsd: 50,
      monthlyRemainingUsd: 2.1,
      monthlyQuotaWarning,
    },
  });

  it("is said once at the start", async () => {
    const { frame } = await start(home(), gateway(true));
    expect(frame().split("Your plan has $2.10 of $50.00 left this month.")).toHaveLength(2);
  });

  it("is not said while enough is left", async () => {
    expect((await start(home(), gateway(false))).frame()).not.toContain("left this month");
  });
});
