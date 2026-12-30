import { describe, expect, it } from "vitest";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createTerminalPreferenceSlashCommands, TERMINAL_PREFERENCE_PROTOCOL } from "./terminal-preferences-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function createHarness(globalJson = false, workflowReceipt?: ChatWorkflowTurnReceipt, typed = false, hasRows = false) {
  const out = capture();
  const err = capture();
  const state = createDefaultChatOperatorState();
  const commands = createTerminalPreferenceSlashCommands({
    io: { stdout: out.stdout, stderr: err.stdout, isTty: typed, stdinIsTty: typed },
    json: globalJson,
    rich: true,
    state,
    hasRows,
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  });
  return {
    out,
    err,
    state,
    run(line: string): void {
      const token = line.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
      const command = commands.find((candidate): candidate is ChatSlashCommand<unknown> =>
        candidate.name === token || candidate.aliases?.includes(token) === true
      );
      if (command === undefined) {
        throw new Error(`No command for ${line}`);
      }
      void command.run(line, {});
    }
  };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("terminal preference slash commands", () => {
  it("keeps no part of a key at the end of a long title", () => {
    const key = `npm_${"aB3dE5gH7jK9mN2pQ4rS6tU8vW1xY3zA5bC7"}`;
    const words = "the plan for the shop in the old town and its bread and cheese ".repeat(3);
    for (let before = 80; before <= 120; before += 1) {
      const h = createHarness();
      h.run(`/title ${words.slice(0, before).trimEnd()} ${key} and more`);
      expect(h.state.title?.startsWith("the plan for the shop")).toBe(true);
      for (let at = 4; at + 6 <= key.length; at += 1) expect(h.state.title).not.toContain(key.slice(at, at + 6));
    }
  });

  it("emits typed JSON command errors for malformed one-value preferences before mutating state", () => {
    for (const { line, token } of [
      { line: "/theme neon --json", token: "/theme" },
      { line: "/statusline on later --json", token: "/statusline" },
      { line: "/statusline maybe --json", token: "/statusline" }
    ]) {
      const h = createHarness();
      const before = {
        theme: h.state.theme,
        statusline: h.state.statusline,
        keymap: h.state.keymap,
        vimMode: h.state.vimMode
      };

      h.run(line);

      expect({
        theme: h.state.theme,
        statusline: h.state.statusline,
        keymap: h.state.keymap,
        vimMode: h.state.vimMode
      }).toEqual(before);
      expect(jsonLines(h.out.text())[0]).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: line,
          token,
          reason: "invalid-arguments",
          args: line.split(/\s+/).slice(1).join(" "),
          valid: expect.arrayContaining(["--json"]),
          commandReference: expect.objectContaining({
            protocol: "omega-chat-terminal-command-reference/v0",
            safeNextCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"]
          }),
          safeNextCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"],
          next: {
            help: `/help ${token.slice(1)}`,
            commandsJson: `/commands ${token.slice(1)} --json`,
            safeCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"]
          }
        })
      });
    }
  });

  it("uses global JSON mode for malformed terminal preferences", () => {
    const h = createHarness(true);

    h.run("/theme neon");

    expect(h.state.theme).toBe("auto");
    expect(jsonLines(h.out.text())[0]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/theme neon",
        token: "/theme",
        reason: "invalid-arguments",
        args: "neon"
      })
    });
  });

  it("says where a palette of `omega theme` is chosen", () => {
    const pointer = "paper-light is a palette of the full-screen chat. Choose it with: omega theme set paper-light\n";
    for (const json of [false, true]) {
      const script = createHarness(json);
      script.run("/theme paper-light");
      expect(script.state.theme).toBe("auto");
      expect(script.err.text()).toBe(pointer);
      // A script's stdout is the refusal alone, as for any other word.
      const other = createHarness(json);
      other.run("/theme neon");
      expect(script.out.text()).toBe(other.out.text().replaceAll("neon", "paper-light"));
      expect(other.err.text()).toBe("");
    }
    const typed = createHarness(false, undefined, true);
    typed.run("/theme paper-light");
    expect(typed.out.text()).toContain("Command not run: /theme expected auto|plain|color.");
    expect(typed.out.text().endsWith(`  ${pointer}`)).toBe(true);
    expect(typed.err.text()).toBe("");
  });

  it("prints clear human errors for malformed terminal preferences", () => {
    const h = createHarness();

    h.run("/statusline maybe");

    expect(h.state.statusline).toBe(true);
    expect(h.out.text()).toContain("Command not run: /statusline expected on|off.");
    expect(h.out.text()).toContain("Arguments: maybe");
    expect(h.out.text()).toContain("Safe next: /terminal-setup --json | /commands --category operator --json | /help operator");
    expect(h.out.text()).toContain("Search: /help statusline");
  });

  it("/statusline says in the full-screen chat, in plain words, what goes and what always stays", () => {
    const h = createHarness(false, undefined, false, true);

    h.run("/statusline");
    expect(h.state.statusline).toBe(false);
    expect(h.out.text()).toContain("What Omega may do, what runs and how much context is left always stay.");
    h.run("/statusline");
    expect(h.state.statusline).toBe(true);
    expect(h.out.text()).toContain("The last row says everything again");
    expect(h.out.text()).not.toContain("statusline=");
    h.run("/statusline off --json");
    expect(jsonLines(h.out.text())).toHaveLength(1);
  });

  it("refuses every /keymap and /vim value: line mode has no vim editing (OT-FIX-TUI-2)", () => {
    for (const { line, token, setting } of [
      { line: "/keymap vim --json", token: "/keymap", setting: "keymap" },
      { line: "/keymap default --json", token: "/keymap", setting: "keymap" },
      { line: "/keymap emacs --json", token: "/keymap", setting: "keymap" },
      { line: "/vim on --json", token: "/vim", setting: "vim" },
      { line: "/vim off --json", token: "/vim", setting: "vim" },
      { line: "/vim maybe --json", token: "/vim", setting: "vim" }
    ]) {
      const h = createHarness();
      h.run(line);
      expect({ keymap: h.state.keymap, vimMode: h.state.vimMode }).toEqual({ keymap: "default", vimMode: false });
      expect(jsonLines(h.out.text())[0]).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: line,
          token,
          reason: "full-screen-terminal-only",
          changed: false,
          honouredBy: expect.objectContaining({ config: `terminalPreferences.${setting === "vim" ? "vimMode" : "keymap"}` })
        })
      });
    }
    const human = createHarness();
    human.run("/keymap vim");
    expect(human.out.text()).toContain("Command not run: /keymap vim \u2014 line mode has no vim editing.");
    expect(human.out.text()).toContain("/keymap vim in the full-screen terminal");
    expect(human.out.text()).toContain("Nothing was changed.");
  });

  it("treats only leading or trailing title --json tokens as receipt controls", () => {
    const h = createHarness();

    h.run("/title Roadmap --json Sync");

    expect(h.state.title).toBe("Roadmap --json Sync");
    expect(jsonLines(h.out.text())).toEqual([]);
    expect(h.out.text()).toContain("title: Roadmap --json Sync");
  });

  it("routes rename as title for JSON receipts and title state", () => {
    const title = createHarness();
    const rename = createHarness();

    title.run("/title Roadmap Sync --json");
    rename.run("/rename Roadmap Sync --json");

    expect(rename.state.title).toBe("Roadmap Sync");
    expect(jsonLines(rename.out.text())).toEqual(jsonLines(title.out.text()));
    expect(jsonLines(rename.out.text())).toEqual([{ title: { protocol: TERMINAL_PREFERENCE_PROTOCOL, title: "Roadmap Sync" } }]);
  });

  it("preserves valid terminal preference receipts and free-form titles", () => {
    const h = createHarness();

    h.run("/title --json Roadmap --json Sync --json");
    h.run("/theme plain --json");
    h.run("/statusline off --json");
    h.run("/keymap --json");
    h.run("/vim --json");

    expect(h.state.title).toBe("Roadmap --json Sync");
    expect(h.state.theme).toBe("plain");
    expect(h.state.statusline).toBe(false);
    expect(h.state.keymap).toBe("default");
    expect(h.state.vimMode).toBe(false);
    expect(jsonLines(h.out.text())).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: expect.objectContaining({ protocol: TERMINAL_PREFERENCE_PROTOCOL, title: "Roadmap --json Sync" }) }),
      expect.objectContaining({ theme: expect.objectContaining({ protocol: TERMINAL_PREFERENCE_PROTOCOL, theme: "plain", richRendering: false }) }),
      expect.objectContaining({ statusline: expect.objectContaining({ protocol: TERMINAL_PREFERENCE_PROTOCOL, statusline: false }) }),
      // OT-FIX-TUI-2: /keymap and /vim only show the preference in line mode, and say what uses it.
      expect.objectContaining({ keymap: expect.objectContaining({ protocol: TERMINAL_PREFERENCE_PROTOCOL, keymap: "default", vimMode: false, appliesTo: "full-screen-terminal" }) }),
      expect.objectContaining({ vim: expect.objectContaining({ protocol: TERMINAL_PREFERENCE_PROTOCOL, vimMode: false, keymap: "default", appliesTo: "full-screen-terminal" }) })
    ]));
  });

  it("threads latest workflow cockpit evidence through terminal preference receipts", () => {
    const workflowReceipt = terminalPreferenceWorkflowReceipt();
    const h = createHarness(false, workflowReceipt);

    h.run("/title Ship Omega OS --json");
    h.run("/theme plain --json");
    h.run("/keymap --json");

    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /theme --json before claiming terminal preference readiness.",
      blocker: "needs setup: next action Inspect /theme --json before claiming terminal preference readiness.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    };
    expect(jsonLines(h.out.text())).toMatchObject([
      { title: { title: "Ship Omega OS", workflow: expectedWorkflow } },
      { theme: { theme: "plain", workflow: expectedWorkflow } },
      { keymap: { keymap: "default", vimMode: false, workflow: expectedWorkflow } }
    ]);

    const human = createHarness(false, workflowReceipt);
    human.run("/statusline");
    expect(human.out.text()).toContain("workflow: needs setup: next action Inspect /theme --json before claiming terminal preference readiness.");
  });
});

function terminalPreferenceWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "terminal preference integration work",
      signalCount: 3,
      signals: ["terminal", "preference", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-terminal-preference",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /theme --json before claiming terminal preference readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 3,
          lanes: ["coder", "direct", "society"],
          researcherLaneCount: 0,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 1,
          fullOrganismLaneMix: false
        }
      }
    }
  };
}

describe("statusline receipts", () => {
  it("reads the status line on an explicit --json without toggling it", () => {
    const h = createHarness();
    h.state.statusline = true;
    h.run("/statusline --json");
    h.run("/statusline --json");
    expect(h.state.statusline).toBe(true);
    expect(jsonLines(h.out.text())).toEqual([
      { statusline: expect.objectContaining({ statusline: true }) },
      { statusline: expect.objectContaining({ statusline: true }) }
    ]);
  });

  it("still toggles on a bare /statusline, also in global JSON mode", () => {
    const h = createHarness(true);
    h.state.statusline = true;
    h.run("/statusline");
    expect(h.state.statusline).toBe(false);
  });

  it("does not repeat the command name in the human receipt", () => {
    const h = createHarness();
    h.run("/statusline off");
    expect(h.out.text()).toContain("statusline: off");
    expect(h.out.text()).not.toContain("statusline=");
  });
});
