/**
 * A paste is text. Ink hands a card a pasted line break as an Enter and a pasted digit as that key, so every card that
 * grants something is asked here through the App (or behind its input guard) whether a paste can answer it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { parseElicitationSchema } from "../elicitation.js";
import { ElicitationForm } from "./components/ElicitationForm.js";
import {
  MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS,
  McpToolsChecklistOverlay,
} from "./components/McpToolsChecklistOverlay.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./theme.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const START = "\u001b[200~";
const END = "\u001b[201~";
const DOWN = "\u001b[B";
const UP = "\u001b[A";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const flat = (frame: string | undefined): string => (frame ?? "").replace(/\s+/gu, " ");

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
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
};

const CARD: TuiApprovalRequest = {
  id: "ap-1",
  command: "make deploy",
  risk: "low",
  allowedDecisions: ["once", "session", "deny"],
};
const CARDS: readonly (readonly [string, TuiApprovalRequest])[] = [
  ["a command", CARD],
  [
    "a file change",
    {
      ...CARD,
      kind: "file_edit",
      detail: "+ one line",
      workspaceContained: true,
      fromLocalGate: true,
    },
  ],
  ["a task plan", { ...CARD, kind: "orchestration" }],
  ["a script", { ...CARD, kind: "orchestration-script" }],
  ["a paid route", { ...CARD, kind: "paid-route" }],
  ["a plugin tool", { ...CARD, kind: "mcp", origin: "plugin example" }],
  [
    "a browser sign-in",
    {
      ...CARD,
      allowPermanent: false,
      takeover: { kind: "browser_login_takeover", loginUrl: "https://example.test/in" },
    },
  ],
];

/** What a paste can be made of, and how it can reach the chat: whole, or with a read for every part. */
const PASTES: readonly (readonly [string, readonly string[]])[] = [
  ["a line break", [`${START}\r${END}`]],
  ["a line break, in three reads", [START, "\r", END]],
  ["a line feed", [`${START}\n${END}`]],
  ["several line breaks", [`${START}\r\r${END}`]],
  ["a text, and its line break in a later read", [`${START}yes`, "\r", END]],
  ["1", [`${START}1${END}`]],
  ["a", [`${START}a${END}`]],
  ["Tab and a line break", [START, "\t", "\r", END]],
  ["an Esc and a line break", [START, "\u001b", "\r", END]],
];

function approvals() {
  let handlers: TuiEventHandlers | undefined;
  const resolveApproval = vi.fn();
  const submit = vi.fn();
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      next.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit,
    interrupt() {},
    resolveApproval,
    stop() {},
  };
  return {
    controller,
    resolveApproval,
    submit,
    emit: (request: TuiApprovalRequest) => handlers?.onApproval(request),
  };
}

async function openCard(request: TuiApprovalRequest) {
  const host = approvals();
  const view = render(
    <ChatApp controller={host.controller} initialStatus={STATUS} columns={110} rows={40} />,
  );
  await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
  host.emit(request);
  await vi.waitFor(() => expect(flat(view.lastFrame())).toMatch(/esc deny/u));
  await promptTakesEnter(); // a choice made before the card could be read is asked for once more
  return { ...host, ...view };
}

/** Puts the highlight on the choice that grants once, long enough ago that an Enter would count. */
async function choose(stdin: { write(data: string): void }, key: string): Promise<void> {
  stdin.write(key);
  await sleep(50);
  await promptTakesEnter();
}

async function paste(
  stdin: { write(data: string): void },
  reads: readonly string[],
): Promise<void> {
  for (const read of reads) {
    stdin.write(read);
    await sleep(20);
  }
  await sleep(60);
}

describe("a paste never answers an approval card", { timeout: 30_000 }, () => {
  it.each(CARDS)(
    "%s: a pasted line break grants nothing, a pressed Enter does",
    async (_name, request) => {
      const { stdin, resolveApproval, lastFrame } = await openCard(request);
      // A file change opens on `once`; walking down from there would leave it.
      if (request.kind !== "file_edit") await choose(stdin, DOWN);
      await paste(stdin, [`${START}\r${END}`]);
      expect(resolveApproval).not.toHaveBeenCalled();
      expect(flat(lastFrame())).toMatch(/esc deny/u);
      // The first arrow gives the keys back to the card, as after any typing.
      await choose(stdin, DOWN);
      if (request.kind === "file_edit") await choose(stdin, DOWN);
      stdin.write("\r");
      await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    },
  );

  it.each(PASTES)("%s: no answer, not even a deny", async (_name, reads) => {
    const { stdin, resolveApproval, submit, lastFrame } = await openCard(CARD);
    await choose(stdin, DOWN);
    await paste(stdin, reads);
    expect(resolveApproval).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(flat(lastFrame())).toMatch(/esc deny/u);
  });

  it("the second Enter of a grant that is saved is not taken from a paste", async () => {
    const { stdin, resolveApproval, lastFrame } = await openCard({
      ...CARD,
      allowedDecisions: ["once", "session", "always", "deny"],
    });
    for (const key of [DOWN, DOWN]) {
      stdin.write(key);
      await sleep(50);
    }
    await choose(stdin, DOWN);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/press enter once more/iu));
    await promptTakesEnter();
    await paste(stdin, [`${START}\r${END}`]);
    expect(resolveApproval).not.toHaveBeenCalled();
  });

  it("an Enter pressed after a paste whose end never came counts again", async () => {
    const { stdin, resolveApproval } = await openCard(CARD);
    await paste(stdin, [START, "\r"]);
    await sleep(1_100);
    stdin.write(DOWN);
    await sleep(50);
    await choose(stdin, DOWN);
    stdin.write("\r");
    await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
  });
});

describe("a paste never answers the directory trust card", { timeout: 30_000 }, () => {
  it.each([
    ...PASTES.filter(([name]) => /line break/u.test(name)),
    ["a space", [`${START} ${END}`]] as const,
  ])("%s", async (_name, reads) => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-pasted-answer-"));
    scratch.push(ws);
    const applyDirectoryTrust = vi.fn();
    const controller = {
      ...createMockTuiController({ schedule: () => {} }),
      applyDirectoryTrust,
    } as ChatTuiController;
    const { stdin, lastFrame } = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={120}
        rows={40}
        workspaceRoot={ws}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
        env={{ OMEGA_HOME: path.join(ws, "home") }}
      />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust card"));
    await choose(stdin, UP);
    await paste(stdin, reads);
    expect(applyDirectoryTrust).not.toHaveBeenCalled();
    expect(flat(lastFrame())).toContain("trust card");
  });
});

const REQUEST = parseElicitationSchema({
  serverName: "example",
  message: "Tell me",
  requestedSchema: {
    type: "object",
    properties: { name: { type: "string", title: "Name" } },
    required: ["name"],
  },
});

function Guarded({ children }: { readonly children: ReactNode }) {
  useTerminalInputGuard({ exitWindowMs: 1_000, onExit: () => {} });
  return children;
}

describe("a paste never sends a form", () => {
  it("the tool list of an MCP server: a pasted space or line break neither ticks a tool nor saves", async () => {
    const [onToggle, onSave] = [vi.fn(), vi.fn()];
    const { stdin } = render(
      <Guarded>
        <McpToolsChecklistOverlay
          theme={defaultTuiTheme}
          server="example"
          items={[{ tool: "write", grade: "mutating", checked: false }]}
          onToggle={onToggle}
          onSave={onSave}
          onClose={() => {}}
        />
      </Guarded>,
    );
    await sleep(MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS + 50);
    stdin.write(DOWN);
    await sleep(20);
    await paste(stdin, [`${START} ${END}`, `${START}\r${END}`]);
    expect([onToggle.mock.calls.length, onSave.mock.calls.length]).toEqual([0, 0]);
    stdin.write(" ");
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledTimes(1));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });

  it("the form of an MCP server: pasted text fills the field, a pasted line break does not send it", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <Guarded>
        <ElicitationForm
          theme={defaultTuiTheme}
          onSubmit={onSubmit}
          onDecline={() => {}}
          onCancel={() => {}}
          request={REQUEST}
        />
      </Guarded>,
    );
    await sleep(50);
    stdin.write("\t");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("press Tab to answer"));
    await paste(stdin, [`${START}Ada`, "\r", END]);
    await paste(stdin, [`${START}\r${END}`]);
    expect(lastFrame() ?? "").toContain("Ada");
    expect(onSubmit).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: "Ada" }));
  });
});
