import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { WaitingLine } from "./WaitingLine.js";

const drafted = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("./kept-drafts.js", async (original) => ({ ...await original<typeof import("./kept-drafts.js")>(), useDrafted: () => drafted.ids }));
const item = (id: string) => ({ id }) as unknown as StudioInterrupt;
const line = () => renderToStaticMarkup(<WaitingLine open={[item("a"), item("b")]} nameOf={(entry) => (entry.id === "a" ? "Refund" : "Discount")} />);

describe("the waiting line", () => {
  it("calls text typed but not yet sent a draft, not an answer", () => {
    drafted.ids = ["a"];
    expect(line()).toContain("2 waiting · Draft, not sent: Refund");
    expect(line()).not.toContain("Answered");
  });
  it("says only the count when nothing was typed", () => {
    drafted.ids = [];
    expect(line()).toContain("2 waiting");
    expect(line()).not.toContain("Draft");
  });
});
