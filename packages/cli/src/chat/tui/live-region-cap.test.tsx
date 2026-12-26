import { useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { describe, expect, it, afterEach } from "vitest";
import { Box, Static, Text, type DOMElement } from "ink";
import { installLiveRegionCap, YOGA_EDGE_TOP } from "./live-region-cap.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";

const renderer = createTrackedInkRenderer();
afterEach(() => {
  renderer.cleanup();
});

const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Chrome whose height changes from INSIDE its own component: the parent (the App) does not re-render. */
function GrowingChrome({ grow }: { readonly grow: MutableRefObject<((rows: number) => void) | undefined> }) {
  const [rows, setRows] = useState(1);
  grow.current = setRows;
  return (
    <Box flexDirection="column">
      {Array.from({ length: rows }, (_, i) => <Text key={i}>{`chrome ${i + 1} of ${rows}`}</Text>)}
    </Box>
  );
}

/**
 * The App's shape: an optional `<Static>` transcript, then non-shrinking chrome above and below a
 * bottom-aligned, clipped live block.
 */
function Region(props: {
  readonly liveRows: number;
  readonly limit: number | undefined;
  readonly footerRows?: number;
  readonly grow: MutableRefObject<((rows: number) => void) | undefined>;
  readonly uninstall?: MutableRefObject<(() => void) | undefined>;
  readonly transcript?: readonly string[];
}) {
  const rootRef = useRef<DOMElement | null>(null);
  const liveRef = useRef<DOMElement | null>(null);
  const limitRef = useRef(props.limit);
  limitRef.current = props.limit;
  useLayoutEffect(() => {
    const uninstall = installLiveRegionCap({ root: () => rootRef.current, limit: () => limitRef.current });
    if (props.uninstall !== undefined) props.uninstall.current = uninstall;
    return uninstall;
  }, []);
  return (
    <Box ref={rootRef} flexDirection="column">
      {props.transcript !== undefined ? (
        <Static items={[...props.transcript]}>{(line) => <Text key={line}>{line}</Text>}</Static>
      ) : null}
      <Box flexDirection="column" flexShrink={0}><Text>header chrome</Text></Box>
      {props.liveRows > 0 ? (
        <Box ref={liveRef} flexDirection="column" flexShrink={1} overflowY="hidden" justifyContent="flex-end">
          <Box flexDirection="column" flexShrink={0}>
            {Array.from({ length: props.liveRows }, (_, i) => <Text key={i}>{`live ${i + 1}`}</Text>)}
          </Box>
        </Box>
      ) : null}
      <Box flexDirection="column" flexShrink={0}>
        <GrowingChrome grow={props.grow} />
        {Array.from({ length: props.footerRows ?? 0 }, (_, i) => <Text key={i}>{`footer ${i + 1}`}</Text>)}
      </Box>
    </Box>
  );
}

const height = (frame: string | undefined): number => (frame ?? "").split("\n").length;

describe("live region hard cap (F16)", () => {
  it("chrome that grows inside its own component shrinks the live block in the same frame, oldest rows first", async () => {
    const grow: MutableRefObject<((rows: number) => void) | undefined> = { current: undefined };
    const { lastFrame } = renderer.render(<Region liveRows={8} limit={11} grow={grow} />);
    await settle();
    expect(height(lastFrame())).toBe(10); // under the limit: nothing is capped
    expect(lastFrame()).toContain("live 1");

    grow.current!(5); // 1 + 8 + 5 = 14 rows > 11
    await settle();
    const frame = lastFrame() ?? "";
    expect(height(frame), frame).toBe(11);
    expect(frame).toContain("header chrome");
    expect(frame).toContain("chrome 5 of 5"); // the chrome is whole
    expect(frame).toContain("live 8"); // the newest live row stays
    expect(frame).not.toMatch(/^live 1$/m); // the oldest are clipped
    expect(frame).not.toContain("live 3");
  });

  it("caps the very commit that MOUNTS the live block (its ref is attached only after layout)", async () => {
    const grow: MutableRefObject<((rows: number) => void) | undefined> = { current: undefined };
    const { rerender, frames, lastFrame } = renderer.render(<Region liveRows={0} limit={11} grow={grow} />);
    await settle();
    const before = frames.length;
    // One commit mounts an 8-row live block AND grows the chrome by 5 rows: 1 + 8 + 1 + 5 = 15 rows.
    rerender(<Region liveRows={8} limit={11} grow={grow} footerRows={5} />);
    await settle();
    const painted = frames.slice(before);
    expect(painted.length).toBeGreaterThan(0);
    for (const frame of painted) expect(height(frame), frame).toBeLessThanOrEqual(11);
    expect(lastFrame()).toContain("footer 5");
    expect(lastFrame()).toContain("live 8");
  });

  it("X01: chrome alone taller than the limit is held at the limit too, and keeps its BOTTOM rows", async () => {
    const grow: MutableRefObject<((rows: number) => void) | undefined> = { current: undefined };
    const { lastFrame, frames } = renderer.render(<Region liveRows={6} limit={11} grow={grow} />);
    await settle();
    const before = frames.length;
    grow.current!(14); // 1 + 6 + 14 = 21 rows; the chrome alone is 15
    await settle();
    for (const frame of frames.slice(before)) expect(height(frame), frame).toBeLessThanOrEqual(11);
    const frame = lastFrame() ?? "";
    expect(height(frame), frame).toBe(11);
    // The bottom (in the App: the composer, the line being typed, its hints, the status bar) stays.
    expect(frame).toMatch(/^chrome 14 of 14$/m);
    expect(frame).toMatch(/^chrome 4 of 14$/m);
    // The top is what gives way: 15 rows of chrome in 11, so the header and the first 3 rows are not painted.
    expect(frame).not.toMatch(/^chrome 3 of 14$/m);
    expect(frame).not.toContain("header chrome");
    expect(frame).not.toContain("live ");
    expect(frame.split("\n")[0]).toBe("chrome 4 of 14");
  });

  it("X01: holds a region with no live block at the limit as well, bottom kept", async () => {
    const grow: MutableRefObject<((rows: number) => void) | undefined> = { current: undefined };
    const { lastFrame } = renderer.render(<Region liveRows={0} limit={11} grow={grow} />);
    await settle();
    grow.current!(12); // 1 + 12 = 13 rows
    await settle();
    const frame = lastFrame() ?? "";
    expect(height(frame), frame).toBe(11);
    expect(frame).toMatch(/^chrome 12 of 12$/m);
    expect(frame).toMatch(/^chrome 2 of 12$/m);
    expect(frame).not.toMatch(/^chrome 1 of 12$/m);
    expect(frame).not.toContain("header chrome");
  });

  it("X01: once the chrome fits again the region is painted from its top, nothing moved", async () => {
    const grow: MutableRefObject<((rows: number) => void) | undefined> = { current: undefined };
    const { lastFrame } = renderer.render(<Region liveRows={3} limit={11} grow={grow} />);
    await settle();
    grow.current!(14); // held: the bottom 11 rows
    await settle();
    expect(lastFrame()).not.toContain("header chrome");
    grow.current!(2); // 1 + 3 + 2 = 6 rows: under the limit
    await settle();
    const frame = lastFrame() ?? "";
    expect(height(frame), frame).toBe(6);
    expect(frame.split("\n")).toEqual(["header chrome", "live 1", "live 2", "live 3", "chrome 1 of 2", "chrome 2 of 2"]);
  });

  it("the cap's Yoga edge is the yoga-layout Edge.Top that Ink lays out with", async () => {
    // Ink's types carry the Yoga node but not its enums; read them from the yoga-layout Ink itself resolves.
    const { createRequire } = await import("node:module");
    const { pathToFileURL } = await import("node:url");
    const inkEntry = createRequire(import.meta.url).resolve("ink");
    const yogaEntry = createRequire(inkEntry).resolve("yoga-layout");
    const yoga = (await import(pathToFileURL(yogaEntry).href)) as { readonly Edge: { readonly Top: number } };
    expect(YOGA_EDGE_TOP).toBe(yoga.Edge.Top);
  });

  it("X01: a transcript line committed while the region is held still reaches the transcript", async () => {
    const grow: MutableRefObject<((rows: number) => void) | undefined> = { current: undefined };
    const { lastFrame, rerender } = renderer.render(<Region liveRows={0} limit={11} grow={grow} transcript={["static 1"]} />);
    await settle();
    grow.current!(14); // held at 11 rows
    await settle();
    rerender(<Region liveRows={0} limit={11} grow={grow} transcript={["static 1", "static 2 committed while held"]} />);
    await settle();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("static 1");
    expect(frame).toContain("static 2 committed while held");
    expect(frame).toContain("chrome 10 of 14");
    expect(frame).toContain("chrome 14 of 14");
    // The offset that keeps the region's bottom does not move the transcript: each static line once, in order.
    expect(frame.indexOf("static 1")).toBeLessThan(frame.indexOf("static 2 committed while held"));
    expect(frame.split("static 2 committed while held").length - 1).toBe(1);
  });

  it("leaves the region alone without a limit and after uninstall", async () => {
    const grow: MutableRefObject<((rows: number) => void) | undefined> = { current: undefined };
    const noLimit = renderer.render(<Region liveRows={8} limit={undefined} grow={grow} />);
    await settle();
    grow.current!(5);
    await settle();
    expect(height(noLimit.lastFrame())).toBe(14);
    noLimit.unmount();

    const uninstall: MutableRefObject<(() => void) | undefined> = { current: undefined };
    const removed = renderer.render(<Region liveRows={8} limit={11} grow={grow} uninstall={uninstall} />);
    await settle();
    uninstall.current!();
    grow.current!(5);
    await settle();
    expect(height(removed.lastFrame())).toBe(14);
  });
});

describe("the cap after the region's box was replaced", () => {
  it("holds the new box, and leaves the old one, whose memory is gone, alone", async () => {
    const heights: Array<(rows: number) => void> = [];
    function Replaceable({ version }: { readonly version: number }) {
      const rootRef = useRef<DOMElement | null>(null);
      const [rows, setRows] = useState(1);
      heights[0] = setRows;
      useLayoutEffect(() => installLiveRegionCap({ root: () => rootRef.current, limit: () => 6 }), []);
      return (
        <Box key={version} ref={rootRef} flexDirection="column">
          {Array.from({ length: rows }, (_, i) => <Text key={i}>{`row ${i + 1}`}</Text>)}
        </Box>
      );
    }
    const { rerender, lastFrame } = renderer.render(<Replaceable version={0} />);
    await settle();
    heights[0]!(12);
    await settle();
    expect(height(lastFrame())).toBe(6);
    for (let version = 1; version <= 20; version += 1) {
      rerender(<Replaceable version={version} />);
      heights[0]!(12 + version);
      await settle(5);
      expect(height(lastFrame()), `version ${version}`).toBe(6);
      expect(lastFrame()).toContain(`row ${12 + version}`);
    }
  });
});
