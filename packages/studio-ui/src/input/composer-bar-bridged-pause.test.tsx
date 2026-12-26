// The pause bar for a bridged LangGraph static breakpoint: an after-side pause says "Paused after X" (those nodes ran), and a
// caller whose list refuses running gets Continue and Stop off, with the reason as their title, as the waiting bar's Stop
// is. A native pause bar reads as it did. Real hooks on the Node lifecycle host (presets/actions.test-helpers.ts).
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ComposerBar, type ComposerBarProps } from "./ComposerBar.js";

const caller = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/caller-may.js", async (original) => ({
  ...(await original<typeof import("../connection/caller-may.js")>()), useCallerRefusal: () => caller.refusal
}));

const REFUSED = "Your role (viewer) cannot run agents here.";
let host: ActionHost | undefined;
const markup = (tree: ReactNode) => renderToStaticMarkup(createElement("div", {}, tree));
const line = (html: string) => /class="composer-bar-line">(.*?)<\/p>/.exec(html)?.[1]?.replace(/<svg.*?<\/svg>/g, "");

beforeEach(() => {
  caller.refusal = null;
  vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal("document", { querySelector: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

const bar = (phase: ComposerBarProps["phase"], onCancel = vi.fn(), onContinue = vi.fn()) =>
  createElement(ComposerBar, { agent: "Graph", phase, onCancel, onContinue, busy: false, problem: undefined });

describe("the pause bar of a bridged breakpoint", () => {
  it("an after-side pause reads Paused after its nodes", () => {
    host = new ActionHost(() => bar({ kind: "paused", before: undefined, after: "A, B", bridged: true }));
    expect(line(markup(host.tree))).toBe("<span>Paused after <strong>A, B</strong></span>");
  });

  it("a before-side bridged pause reads as the native one does, with Stop and Continue on", () => {
    const onCancel = vi.fn(), onContinue = vi.fn();
    host = new ActionHost(() => bar({ kind: "paused", before: "Tools", bridged: true }, onCancel, onContinue));
    expect(line(markup(host.tree))).toBe("<span>Paused before <strong>Tools</strong></span>");
    const stop = controls(host.tree, "run-stop")[0]!, go = controls(host.tree, "run-action")[0]!;
    expect(stop.props).toMatchObject({ title: "Stop this turn (⌘.)" });
    expect(go.props).toMatchObject({ title: "Continue (⌘↵)" });
    expect((go.props as Record<string, unknown>)["aria-disabled"]).toBeUndefined();
    go.props.onClick?.();
    stop.props.onClick?.();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("a caller refused running gets Continue and Stop off, with the refusal as their title", () => {
    caller.refusal = REFUSED;
    const onCancel = vi.fn(), onContinue = vi.fn();
    host = new ActionHost(() => bar({ kind: "paused", before: "Tools", bridged: true }, onCancel, onContinue));
    const stop = controls(host.tree, "run-stop")[0]!, go = controls(host.tree, "run-action")[0]!;
    for (const button of [stop, go]) {
      expect(button.props).toMatchObject({ title: REFUSED, "aria-disabled": true });
      button.props.onClick?.();
    }
    expect(onContinue).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("a turn that was cut off offers them neither Continue nor Stop, and says why beside it", () => {
    const cutOff = (answerPending: boolean, onCancel = vi.fn(), onContinue = vi.fn()) =>
      bar({ kind: "interrupted", during: "Tools", cause: undefined, answerPending }, onCancel, onContinue);
    for (const [pending, id] of [[false, "run-action"], [true, "run-stop"]] as const) {
      caller.refusal = REFUSED;
      const onCancel = vi.fn(), onContinue = vi.fn();
      host = new ActionHost(() => cutOff(pending, onCancel, onContinue));
      const button = controls(host.tree, id)[0]!;
      expect(button.props).toMatchObject({ title: REFUSED, "aria-disabled": true });
      button.props.onClick?.();
      expect([onCancel.mock.calls.length, onContinue.mock.calls.length]).toEqual([0, 0]);
      expect(markup(host.tree)).toContain(`data-testid="refused-note">${REFUSED}<`);
      host.unmount();
      caller.refusal = null;
      host = new ActionHost(() => cutOff(pending, onCancel, onContinue));
      controls(host.tree, id)[0]!.props.onClick?.();
      expect(onCancel.mock.calls.length + onContinue.mock.calls.length).toBe(1);
      expect(markup(host.tree)).not.toContain("refused-note");
      host.unmount();
    }
    host = undefined;
  });

  it("a native pause bar reads the same whatever the caller's list says", () => {
    const native = () => {
      const shown = new ActionHost(() => bar({ kind: "paused", before: "Review" }));
      const html = markup(shown.tree);
      shown.unmount();
      return html;
    };
    const open = native();
    caller.refusal = REFUSED;
    expect(native()).toBe(open);
    expect(open).not.toContain("aria-disabled");
    expect(open).toContain("Paused before <strong>Review</strong>");
  });
});
