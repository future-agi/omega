import { Text, useInput } from "ink";
import type React from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { useLiveState } from "./live-state.js";

/**
 * The hook both the Composer (folding the draft) and App (consuming it) stand on, tested directly on
 * the property that matters: a keypress reads what the PREVIOUS keypress wrote, even when React has
 * not committed in between. The control below is the same component on plain `useState`, so the test
 * shows the defect and the fix side by side rather than asserting the fix in a vacuum.
 */

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

/** Append every printable key to a LIVE fold; render the painted copy. */
function LiveFold({ onFold }: { readonly onFold: (v: string) => void }): React.ReactElement {
  const [painted, set, read] = useLiveState("");
  useInput((input) => {
    if (input.length === 0) { return; }
    const next = read() + input;
    set(next);
    onFold(next);
  });
  return <Text>[{painted}]</Text>;
}

/** The same fold on ordinary state — one commit behind, which is the whole defect. */
function StaleFold({ onFold }: { readonly onFold: (v: string) => void }): React.ReactElement {
  const [painted, set] = useState("");
  useInput((input) => {
    if (input.length === 0) { return; }
    const next = painted + input;
    set(next);
    onFold(next);
  });
  return <Text>[{painted}]</Text>;
}

const burst = (stdin: { write: (s: string) => void }, text: string): void => {
  for (const ch of [...text]) { stdin.write(ch); }
};

describe("useLiveState", () => {
  it("folds every keystroke of an uncommitted burst — the read is exact at the keypress", async () => {
    const folds: string[] = [];
    const { stdin, lastFrame } = render(<LiveFold onFold={(v) => folds.push(v)} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[]"));

    burst(stdin, "abcdef"); // one synchronous task: React commits nothing in between

    expect(folds).toEqual(["a", "ab", "abc", "abcd", "abcde", "abcdef"]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[abcdef]"));
  });

  it("ordinary useState loses the whole burst but the last key — the defect, kept measurable", async () => {
    const folds: string[] = [];
    const { stdin, lastFrame } = render(<StaleFold onFold={(v) => folds.push(v)} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[]"));

    burst(stdin, "abcdef");

    expect(folds).toEqual(["a", "b", "c", "d", "e", "f"]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[f]"));
  });

  it("an updater function resolves against the live value, not the painted one", async () => {
    const folds: string[] = [];
    const { stdin, lastFrame } = render(
      <LiveUpdater onFold={(v) => folds.push(v)} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[]"));

    burst(stdin, "xyz");

    expect(folds).toEqual(["x", "xy", "xyz"]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[xyz]"));
  });

  it("the painted copy is a real state value — it re-renders on change", async () => {
    const { stdin, lastFrame } = render(<LiveFold onFold={() => {}} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[]"));
    stdin.write("q");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[q]"));
    stdin.write("r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[qr]"));
  });
});

/** Same fold, written through the updater form an overlay uses to append stray input. */
function LiveUpdater({ onFold }: { readonly onFold: (v: string) => void }): React.ReactElement {
  const [painted, set, read] = useLiveState("");
  useInput((input) => {
    if (input.length === 0) { return; }
    set((prev) => prev + input);
    onFold(read());
  });
  return <Text>[{painted}]</Text>;
}
