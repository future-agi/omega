/**
 * TUI COMMAND AUDIT — real-use-case permutation SIMULATIONS.
 *
 * The owner asked to "audit each and every command + its feedback, list the options, list real use
 * cases, run 5 permutations, simulate the usage, test and fix." This suite is the simulate/test half:
 * each `describe` is one real use case a person types, exercised across ≥5 permutations against the
 * PURE command resolver/router (no runtime, so it is fast + deterministic on a memory-constrained box).
 * Controller-level behaviours that need a live turn (full-access launch flags, remember persistence,
 * live /cost) are simulated in `live-controller.test.ts`.
 *
 * Every case here maps to a specific audit defect that was fixed:
 *   D5  — bare `/continue` errored "missing session id"           → now an alias of `/resume`
 *   D4  — `/remember <fact>` silently dropped the fact             → now a `remember` model/store turn
 *   D12 — `/backend` `/modelswitch` `/eff` `/evidence` dead-ended  → now aliased to the real command
 */
import { describe, it, expect } from "vitest";
import { allSlashCommandEntries, resolveTuiSlash, routeChatSubmit, TUI_NATIVE_COMMANDS, type TuiSubmitHandlers } from "./slash.js";
import { launchRequestsFullAccess, applyOperatorControlFrame, createChatOperatorState } from "../operator-state.js";
import { createSocietyNarrator, type SocietyNarrationLine } from "./society-narration.js";
import type { SocietyEvent } from "../../society/contract.js";

/** A spy handler set: records the last args each handler was called with, keyed by name. */
function spyHandlers(): TuiSubmitHandlers & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {};
  const mk = (k: string) => (...a: unknown[]) => { calls[k] = a; };
  return {
    calls,
    help: mk("help"), modelPicker: mk("modelPicker") as (q?: string) => void, onboarding: mk("onboarding"),
    clear: mk("clear"), exit: mk("exit"), interrupt: mk("interrupt"),
    verbosity: mk("verbosity") as (m: "toggle" | "compact" | "verbose") => void, sessions: mk("sessions"), continueTurn: mk("continueTurn"),
    theme: mk("theme") as (n?: string) => void, skin: mk("skin") as (n?: string) => void,
    indicator: mk("indicator") as (n?: string) => void, keys: mk("keys"),
    workflowMode: mk("workflowMode") as (m?: "auto" | "direct" | "organism" | "society" | "elastic") => void,
    societyMode: mk("societyMode") as (m: "toggle" | "on" | "off" | "auto" | "elastic") => void,
    talk: mk("talk") as (t?: string) => void, processes: mk("processes"), memory: mk("memory"),
    memorySearch: mk("memorySearch") as (q?: string) => void,
    remember: mk("remember") as (f: string) => void, forget: mk("forget") as (q?: string) => void,
    correction: mk("correction") as (c: "/correct" | "/learn", p?: string) => void, skills: mk("skills"),
    societyConfig: mk("societyConfig") as (v?: "depth" | "agents", n?: number) => void, overview: mk("overview"),
    mode: mk("mode") as (t?: string) => void,
    browserMode: mk("browserMode") as (t?: "auto" | "approve" | "status" | "toggle") => void, login: mk("login"),
    mcpAdd: mk("mcpAdd") as (a: readonly string[]) => void, mcpReconnect: mk("mcpReconnect") as (t: string | undefined) => void,
    mcpKey: mk("mcpKey") as (e: string) => void, schedule: mk("schedule") as (a: readonly string[]) => void,
    importConfig: mk("importConfig") as (t?: string) => void, diff: mk("diff") as (a: readonly string[]) => void,
    undo: mk("undo"), redo: mk("redo"), backendSlash: mk("backendSlash") as (c: string) => void,
    task: mk("task") as (t: string) => void,
  };
}

// ── USE CASE 0 — "give the agent unlimited access at launch" (D2) ────────────────────────────────
// Before: --yolo/--full-access/--dangerously-allow-all-tools were honored ONLY in line-mode; the
// interactive TUI early-returned before that code, so the flags were silently ignored. The wiring is
// now one shared predicate used by both surfaces — tested here across all 5 permutations.
describe("D2 — use case: easy full access at launch", () => {
  it("--yolo requests full access (the owner's exact word)", () => {
    expect(launchRequestsFullAccess(["--model", "fixture", "--yolo"])).toBe(true);
  });
  it("--full-access and --dangerously-allow-all-tools also request full access", () => {
    expect(launchRequestsFullAccess(["--full-access"])).toBe(true);
    expect(launchRequestsFullAccess(["--dangerously-allow-all-tools"])).toBe(true);
  });
  it("no flag stays fail-closed — full access is opt-in, never inferred", () => {
    expect(launchRequestsFullAccess(["--model", "fixture"])).toBe(false);
    expect(launchRequestsFullAccess([])).toBe(false);
  });
  it("a substring is not enough — only the exact flag counts (no accidental grants)", () => {
    expect(launchRequestsFullAccess(["--yolo-mode", "--not-full-access"])).toBe(false);
  });
});

// ── USE CASE 0b — "my personality / goal / agent-lane preference actually reaches the model" (D3) ─
// Before: `/personality`, `/output-style`, `/agent` and `/goal` side-notes printed success receipts
// but the TUI turn builder never called applyOperatorControlFrame, so none reached the model. The TUI
// now applies the SAME frame line mode does — proven here at the pure-function boundary it depends on.
describe("D3 — use case: operator control plane reaches the model", () => {
  it("default posture is a pure passthrough (no operator-control-plane wrapper)", () => {
    const state = createChatOperatorState(undefined);
    expect(applyOperatorControlFrame("do the thing", state)).toBe("do the thing");
  });
  it("a set personality is injected into the model input", () => {
    const state = createChatOperatorState(undefined);
    state.personality = "terse";
    const out = applyOperatorControlFrame("do the thing", state);
    expect(out).toContain("<operator-control-plane>");
    expect(out).toContain("Personality: terse");
    expect(out).toContain("do the thing"); // the real prompt is preserved after the frame
  });
  it("goal, agent lane, and side-notes all reach the model when set", () => {
    const state = createChatOperatorState(undefined);
    state.goal = "ship the release";
    state.activeAgent = "coder";
    state.sideNotes.push("prefer small diffs");
    const out = applyOperatorControlFrame("fix the bug", state);
    expect(out).toContain("Active goal: ship the release");
    expect(out).toContain("Preferred agent lane: coder");
    expect(out).toContain("prefer small diffs");
  });
});

// ── USE CASE 1 — "resume my last conversation" / "continue cancelled work" (D5 + resume-after-cancel)
// Before: bare `/continue` fell to the backend, which required a session id → "missing session id".
// Now bare `/continue` is its OWN action: the App resumes a just-cancelled turn if one is pending,
// else falls back to the session picker. Bare `/resume` remains the pure session picker.
describe("D5 — use case: continue cancelled work / resume a prior conversation", () => {
  it("bare /continue is the continueTurn action (resume cancelled work, else session picker)", () => {
    expect(resolveTuiSlash("/continue")).toEqual({ kind: "continueTurn" });
  });
  it("bare /resume opens the session picker (unchanged)", () => {
    expect(resolveTuiSlash("/resume")).toEqual({ kind: "sessions" });
  });
  it("/continue <id> speaks the /resume grammar through the picker's resume path", () => {
    // Was a passthrough to the backend `/resume`, which switched the model history while the screen
    // kept the old transcript. Same target grammar, now resolved + reloaded by the App.
    expect(resolveTuiSlash("/continue 2")).toEqual({ kind: "resumeSession", target: "2" });
    expect(resolveTuiSlash("/continue my-release-branch")).toEqual({ kind: "resumeSession", target: "my-release-branch" });
  });
  it("/resume <id> resolves to the typed-resume action (transcript follows the switch)", () => {
    expect(resolveTuiSlash("/resume 3")).toEqual({ kind: "resumeSession", target: "3" });
  });
  it("routeChatSubmit dispatches bare /continue to the continueTurn handler", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/continue", h)).toBe("continueTurn");
    expect(h.calls.continueTurn).toEqual([]);
  });
  it("/continue is a first-class TUI palette row, not an alias of /handoff", async () => {
    expect(TUI_NATIVE_COMMANDS.some((c) => c.name === "/continue")).toBe(true);
    const entries = await allSlashCommandEntries();
    const cont = entries.find((e) => e.name === "/continue");
    expect(cont?.isAlias).not.toBe(true);
    expect(cont?.acceptsArgs).not.toBe(true);
    expect(cont?.summary.toLowerCase()).toMatch(/cancelled|past conversation/);
    const handoff = entries.find((e) => e.name === "/handoff");
    expect(handoff?.summary.toLowerCase()).not.toContain("continue");
    // The first call pulls in the ~296-command palette, whose module graph reaches @omega/core. In the
    // SHIPPED build that costs 16ms (measured against `dist/`: @omega/core is already loaded by the
    // live controller, so the palette import is marginal). Under vitest it is 12-18s of TypeScript
    // transform on a loaded box, which is why this one test needs more than the 5s default. There is no
    // product latency behind this number — do not "fix" it by making the palette lazier.
  }, 60_000);
});

// ── USE CASE 2 — "remember a fact about me" (D4) ─────────────────────────────────────────────────
// Before: `/remember <fact>` passed through to a non-existent backend command → "(no output)", fact lost.
describe("D4 — use case: remember / inspect a durable fact", () => {
  it("/remember <fact> resolves to a remember turn carrying the fact", () => {
    expect(resolveTuiSlash("/remember I prefer ISO-8601 dates")).toEqual({ kind: "remember", fact: "I prefer ISO-8601 dates" });
  });
  it("bare /remember and /recall list memory (do not attempt to store an empty fact)", () => {
    expect(resolveTuiSlash("/remember")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/memory")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/recall")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/recall payment")).toEqual({ kind: "memorySearch", query: "payment" });
  });
  it("routeChatSubmit dispatches /remember <fact> to the remember handler with the fact", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/remember my name is Tomasz", h)).toBe("remember");
    expect(h.calls.remember).toEqual(["my name is Tomasz"]);
    // bare form goes to the memory list handler, never remember
    expect(routeChatSubmit("/remember", h)).toBe("memory");
  });
});

// ── USE CASE 3 — "I typed a plausible name for a real feature" (D12) ─────────────────────────────
// Before: none were registered → every one dead-ended at a silent "(no output)".
describe("D12 — use case: plausible command names route to the real command", () => {
  it("/backend and /modelswitch open the cross-vendor model picker", () => {
    expect(resolveTuiSlash("/backend")).toEqual({ kind: "modelPicker" });
    expect(resolveTuiSlash("/modelswitch")).toEqual({ kind: "modelPicker" });
    expect(resolveTuiSlash("/backend codex")).toEqual({ kind: "modelPicker", query: "codex" });
  });
  it("/eff is the short form of /effort", () => {
    expect(resolveTuiSlash("/eff")).toEqual({ kind: "passthrough", text: "/effort" });
    expect(resolveTuiSlash("/eff high")).toEqual({ kind: "passthrough", text: "/effort high" });
  });
  it("/evidence routes to the real /release evidence path", () => {
    expect(resolveTuiSlash("/evidence")).toEqual({ kind: "passthrough", text: "/release evidence" });
  });
});

// ── USE CASE 5 — "delegate to the society and watch it work" (D16) ───────────────────────────────
// Before: the society rendered only a static tree panel ("big prints") with no running commentary.
// Now the engine's raw SocietyEvent stream narrates conversationally in real time.
describe("D16 — use case: conversational society narration", () => {
  const drive = (events: readonly SocietyEvent[], cap?: number): SocietyNarrationLine[] => {
    const out: SocietyNarrationLine[] = [];
    const narrate = createSocietyNarrator((line) => out.push(line), cap);
    for (const e of events) narrate(e);
    return out;
  };

  it("narrates the discrete lifecycle: plan → who's working → who DMs whom → who finished", () => {
    const lines = drive([
      { kind: "plan", nodeId: "root", title: "ship the release notes" },
      { kind: "agent.start", nodeId: "root", agentId: "a1", label: "researcher", task: "gather the changelog" },
      { kind: "mesh", from: "researcher", to: "writer", content: "here are the 3 headline changes" },
      { kind: "agent.end", nodeId: "root", agentId: "a1", ok: true, summary: "found 12 merged PRs" },
    ]);
    const text = lines.map((l) => l.text);
    expect(text[0]).toContain("Team starting — ship the release notes");
    expect(text[1]).toContain("researcher is on it");
    expect(text[1]).toContain("gather the changelog");
    expect(text[2]).toContain("researcher → writer");
    expect(text[3]).toContain("✓ researcher finished");
    expect(text[3]).toContain("found 12 merged PRs");
  });

  it("does NOT narrate per-token deltas or per-call tool events (no flood; tools are carded elsewhere)", () => {
    const lines = drive([
      { kind: "agent.delta", nodeId: "root", agentId: "a1", text: "tok" },
      { kind: "agent.tool", nodeId: "root", agentId: "a1", toolName: "grep", ok: true },
      { kind: "tool", nodeId: "root", agentId: "a1", name: "grep", state: "ok" },
      { kind: "final", text: "the answer" },
    ]);
    expect(lines).toHaveLength(0);
  });

  it("a rollup is a short together-line, not a sigma dump", () => {
    const lines = drive([{ kind: "rollup", nodeId: "root", summary: "three options compared" }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toBe("Together: three options compared");
  });

  it("a failed member reads as a snag, and child-node plans don't add headline noise", () => {
    const lines = drive([
      { kind: "plan", nodeId: "child", parentId: "root", title: "subtask" },
      { kind: "agent.end", nodeId: "root", agentId: "a2", ok: false },
    ]);
    expect(lines).toHaveLength(1); // the child plan is suppressed; only the end line shows
    expect(lines[0]!.text).toContain("hit a snag");
  });

  it("honors the hard line cap so a pathological run can't flood the transcript", () => {
    const many: SocietyEvent[] = Array.from({ length: 50 }, (_v, i) => ({ kind: "mesh", from: "a", to: "b", content: `msg ${i}` }));
    const lines = drive(many, 10);
    expect(lines).toHaveLength(11); // the ten, and one that says where the rest is
    expect(lines.at(-1)?.text).toContain("⌃A shows all of them");
  });
});
