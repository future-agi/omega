// @vitest-environment jsdom
// A name the server capped (STUDIO_CALLER_NAME_MAX, 64 characters: the first 63 it kept and its cap marker "…") reads whole in the
// caller popover's heading, wrapped, with the marker kept and the cut said in words after it, "(shortened by the server)": without the
// marker the last kept letters read as the end of the name. Deterministic component rendering; not browser evidence.
import type { StudioCaller } from "@omega/studio-protocol/client";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CallerPopover } from "./CallerPopover.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

describe("a capped name in the caller popover's heading", () => {
  it("shows every character the server kept and its marker, then (shortened by the server), with no truncating style", () => {
    // An 80-character name as the server gives it: 63 characters kept and the marker, 64 in all.
    const given = "Maximiliana Theodora Bartholomew-Featherstonehaugh of the Northern Marches and Isles";
    const kept = [...given].slice(0, 63).join("");
    const caller: StudioCaller = { name: `${kept}…`, kind: "user", id: "u-long", may: ["run"] };
    expect([...caller.name]).toHaveLength(64);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<CallerPopover caller={caller} capabilities={[]} close={() => undefined} signOut={() => undefined} />));
    const heading = host.querySelector<HTMLElement>("#caller-popover-title")!;
    expect(heading.textContent).toBe(`Signed in as ${kept}… (shortened by the server)`);
    // Nothing cuts it: no ellipsis, no single line, no hidden overflow on the heading or the box around it; the stylesheet wraps it.
    for (const element of [heading, heading.parentElement!]) {
      expect(element.style.textOverflow).toBe("");
      expect(element.style.whiteSpace).toBe("");
      expect(element.style.overflow).toBe("");
    }
    const css = readFileSync(`${process.cwd()}/src/theme/studio.css`, "utf8");
    const rule = css.match(/\.caller-popover-title\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule).not.toMatch(/text-overflow|nowrap|overflow:\s*hidden|line-clamp/);
  });
});
