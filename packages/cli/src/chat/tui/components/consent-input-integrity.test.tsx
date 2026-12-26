import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { TrustPrompt } from "./TrustPrompt.js";
import { keyAlone, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import type { TuiApprovalRequest } from "../types.js";

/**
 * W5-01 · CONSENT INTEGRITY — the option that gets APPLIED must be the option on the screen, and a
 * paste at a security prompt must not type terminal syntax into the user's next message.
 *
 * ── WHY THE COMMIT-WINDOW TESTS EXIST ───────────────────────────────────────────────────────────
 *
 * `useInput` closes over React state, and React commits asynchronously. A navigation key and the Enter
 * that follows it inside ONE commit window are therefore both judged against the PREVIOUS highlight if
 * the handler reads state — so Enter applies an option the user has already moved off. With the menu
 * ordered by escalating permission that is not a cosmetic bug: it decides a DIFFERENT grant than the
 * one the operator is looking at. Both overlays read the highlight from a ref for exactly this reason.
 *
 * The existing suites always `await` a render between the arrow and the Enter, which is precisely the
 * case a state read still passes. These write the two keys with NO await, so replacing either
 * `selRef.current` with the `sel` state fails them.
 */

const ESC = String.fromCharCode(27);
const DOWN = `${ESC}[B`;
const UP = `${ESC}[A`;
const ENTER = "\r";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Ink attaches its stdin listener on mount — a chunk written before that is dropped on the floor. */
const SETTLE = 50;

const request: TuiApprovalRequest = {
  id: "req-consent-1",
  command: "rm -rf /tmp/build",
  risk: "high",
  factor: "filesystem write"
};

// The choices stand below each other: `once · deny · session · always`, and this card opens on the second one.
describe("ApprovalOverlay — the decision applies the option on screen (ref, not state)", () => {
  it("↑ then Enter inside ONE commit window approves `once`, not the `deny` it opened on", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    stdin.write(UP);
    stdin.write(ENTER); // no await — React has not re-rendered between the two keys
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith("once");
  });

  it.each([
    ["↑↓↓", [UP, DOWN, DOWN], "session"],
    ["↑↓", [UP, DOWN], "deny"],
  ] as const)("%s then Enter in one commit window takes the choice it ends on — every step is counted", async (_name, keys, decision) => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    for (const key of keys) stdin.write(key);
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onDecide.mock.calls).toEqual([[decision]]);
  });

  // `always` is the last choice, two steps from `deny`: arrows and one Enter must still stop at the persisted
  // grant's second Enter — the rule that keeps `always` from riding one key.
  it("arrows and one Enter still cost `always` its second, explicit Enter", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    stdin.write(DOWN);
    stdin.write(DOWN);
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
    await keyAlone();
    stdin.write(ENTER);
    await keyAlone();
    expect(onDecide.mock.calls).toEqual([["always"]]);
  });

  it("↑ past the end of the menu clamps — it never wraps to the other end", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    for (let i = 0; i < 8; i += 1) stdin.write(UP);
    stdin.write(ENTER);
    stdin.write(ENTER); // the same press, still held down
    await keyAlone();
    expect(onDecide.mock.calls).toEqual([["once"]]);
  });

  it("↓ past the end of the menu clamps on `always`, and an Enter that is held down there saves nothing", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    for (let i = 0; i < 8; i += 1) stdin.write(DOWN);
    stdin.write(ENTER);
    stdin.write(ENTER); // the same press, still held down
    await keyAlone();
    expect(onDecide).not.toHaveBeenCalled();
    expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain("press Enter once more, or 3, to save it");
  });
});

describe("ApprovalOverlay — a paste at the prompt is the user talking, not terminal syntax", () => {
  it("hands the composer the sentence WITHOUT the bracketed-paste markers", async () => {
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={() => {}} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    // Ink strips the ESC from an unrecognised sequence, so the overlay sees the bare markers.
    stdin.write("[200~");
    await sleep(5);
    stdin.write("actually, run the tests first");
    await sleep(5);
    stdin.write("[201~");
    await sleep(SETTLE);
    expect(onStrayInput.mock.calls.flat().join("")).toBe("actually, run the tests first");
  });

  it("a marker-only chunk is not typing: it does not reach the composer, and the keys go on working", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await promptTakesEnter();
    stdin.write("[200~");
    stdin.write("[201~");
    await sleep(SETTLE);
    expect(onStrayInput).not.toHaveBeenCalled();
    stdin.write("1");
    await keyAlone();
    expect(onDecide.mock.calls).toEqual([["once"]]);
  });

  it("a pasted SENTENCE still arms the barrier — Enter after it must not decide", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    stdin.write("[200~");
    await sleep(5);
    stdin.write("ok do this instead");
    await sleep(5);
    stdin.write("[201~");
    await sleep(5);
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
  });
});

describe("TrustPrompt — the decision applies the option on screen (ref, not state)", () => {
  const ceremony = buildTrustCeremony({ workspaceRoot: "/tmp/a-new-repo" });

  it("↓ then Enter in one commit window targets `reduced` — the option moved to, not the one it opened on", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={ceremony} onDecide={onDecide} onStrayInput={() => {}} columns={100} />
    );
    await promptTakesEnter();
    stdin.write(DOWN);
    stdin.write(ENTER); // no await: a stale highlight would read `trusted` (where the card opens) and decide it
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith({ kind: "decide", decision: "reduced", remember: false });
  });

  // TUI-B08 (X16) — one Enter answers the card: trust for this session, nothing saved.
  it("Enter with no navigation trusts for this session only — it saves nothing", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={ceremony} onDecide={onDecide} onStrayInput={() => {}} columns={100} />
    );
    await promptTakesEnter();
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledWith({ kind: "decide", decision: "trusted", remember: false });
  });

  it("a paste hands back the sentence without the markers, and never decides", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={ceremony} onDecide={onDecide} onStrayInput={onStrayInput} columns={100} />
    );
    await promptTakesEnter();
    stdin.write("[200~");
    await sleep(5);
    stdin.write("stop, run the tests first");
    await sleep(5);
    stdin.write("[201~");
    await sleep(SETTLE);
    expect(onStrayInput.mock.calls.flat().join("")).toBe("stop, run the tests first");
    expect(onDecide).not.toHaveBeenCalled();
  });
});
