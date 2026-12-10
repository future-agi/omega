// @vitest-environment jsdom
// A file a channel turn sent that the serve holds back (over the 20 MB file limit, past 10 files, or over 25 MB in all) shows
// that state on its row with what to do next, and keeps Download. A Studio turn sends nothing to a chat, so its rows say nothing.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnswerView } from "./AnswerView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MIB = 1024 * 1024;
const part = (name: string, bytes: number) => ({ type: "file", filename: name, mimeType: "text/plain", data: Buffer.alloc(bytes, 97).toString("base64") });
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { Object.assign(URL, { createObjectURL: vi.fn(() => "blob:studio/1"), revokeObjectURL: vi.fn() }); });
afterEach(async () => { if (root !== undefined) await act(async () => { root!.unmount(); }); host?.remove(); root = undefined; host = undefined; });
async function mount(element: ReactElement): Promise<HTMLElement[]> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 8; tick += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return [...host.querySelectorAll<HTMLElement>('[data-testid="answer-file"]')];
}

describe("a channel turn's file that was not sent", () => {
  it("says it is too large, with its size and the limit, and offers a smaller copy; Download stays", async () => {
    const rows = await mount(<AnswerView agent="Desk" turn channel output={[{ type: "text", text: "Here." }, part("big.txt", 21 * MIB), part("report.txt", 17)]} />);
    expect(rows[0]!.textContent).toContain("Not sent to the chat: too large (21.0 MB; the limit is 20 MB). Ask Desk for a smaller copy, or download it here.");
    expect(rows[0]!.querySelector('[data-testid="answer-file-download"]')).not.toBeNull();
    expect(rows[1]!.textContent).not.toContain("Not sent");
  });

  it("says a file past the tenth is too many, and a file that takes a reply over 25 MB is over the total", async () => {
    const many = Array.from({ length: 11 }, (_, index) => part(`f${index}.txt`, 5));
    const rows = await mount(<AnswerView agent="Desk" turn channel output={[{ type: "text", text: "Here." }, ...many]} />);
    expect(rows.slice(0, 10).every((row) => !row.textContent!.includes("Not sent"))).toBe(true);
    expect(rows[10]!.textContent).toContain("Not sent to the chat: too many files (the limit is 10 in one reply). Ask Desk for the rest in another message.");
    await act(async () => { root!.unmount(); }); root = undefined; host!.remove();
    const total = await mount(<AnswerView agent="Desk" turn channel output={[{ type: "text", text: "Here." }, part("a.txt", 15 * MIB), part("b.txt", 15 * MIB)]} />);
    expect(total[0]!.textContent).not.toContain("Not sent");
    expect(total[1]!.textContent).toContain("Not sent to the chat: over the 25 MB limit for one reply. Ask Desk to send it in a separate message.");
  });

  it("says nothing for a turn that did not come from a channel", async () => {
    const rows = await mount(<AnswerView agent="Desk" turn output={[{ type: "text", text: "Here." }, part("big.txt", 21 * MIB)]} />);
    expect(rows[0]!.textContent).not.toContain("Not sent");
  });
});
