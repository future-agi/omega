// @vitest-environment jsdom
// Run settings are for the next turns this caller sends: a caller whose role may not run the agent (a viewer; the server's list for
// this caller, composer-refusal.ts) is shown them as they stand but cannot change them. Every field is off (one disabled fieldset),
// Reset and Done are not offered, only Close is (and takes focus), the reason "Your role can't run agents or send messages" is the line under
// the title, and submitting the form hands back nothing. A caller who may run changes them and presses Done as before. Real
// components on a connection whose info names the caller; deterministic component interactions in jsdom, not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { COMPOSER_REFUSED_WORDS } from "../input/composer-refusal.js";
import { DEFAULT_RUN_OPTIONS } from "./run-options.js";
import { RunOptionsSheet } from "./RunOptionsSheet.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });

const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "threads:create"] };

async function show(caller: StudioCaller): Promise<{ page: HTMLElement; onDone: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  vi.spyOn(connection.api, "send").mockResolvedValue({ projects: [] } as never);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onDone = vi.fn(), close = vi.fn();
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <RunOptionsSheet value={DEFAULT_RUN_OPTIONS} onDone={onDone} close={close} stateless={false} canSeed reasoning
      model={<label className="run-option"><span>Model</span><select data-testid="option-model"><option>Default</option></select></label>} />
  </ConnectionProvider>));
  return { page: host, onDone, close };
}
const fields = (page: ParentNode) => [...page.querySelectorAll<HTMLElement>('[data-testid="run-options-sheet"] :is(select, input, textarea)')];
const action = (page: ParentNode, words: string) => [...page.querySelectorAll<HTMLButtonElement>(".run-options-actions button")].find((button) => button.textContent === words);

describe("Run settings for a caller whose role may not run the agent", () => {
  it("shows every field off, and says why on the line under the title", async () => {
    const { page } = await show(viewer);
    expect(fields(page).length).toBeGreaterThanOrEqual(7);
    for (const field of fields(page)) expect(field.matches(":disabled"), field.getAttribute("data-testid") ?? field.tagName).toBe(true);
    const title = page.querySelector("#run-options-title")!;
    const note = title.nextElementSibling!;
    expect(note.getAttribute("data-testid")).toBe("refused-note");
    expect(note.textContent).toBe(COMPOSER_REFUSED_WORDS);
    expect(note.classList.contains("refused-line")).toBe(true);
    expect(page.querySelector('[data-testid="run-options-sheet"]')!.getAttribute("aria-describedby")).toBe(note.id);
  });

  it("offers only Close: no Reset and no Done, and Close takes focus and closes", async () => {
    const { page, close } = await show(viewer);
    expect(action(page, "Reset")).toBeUndefined();
    expect(action(page, "Done")).toBeUndefined();
    expect(action(page, "Cancel")).toBeUndefined();
    const closeButton = action(page, "Close")!;
    expect(document.activeElement).toBe(closeButton);
    await act(async () => { closeButton.click(); });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("hands back no settings when the form is submitted anyway (Enter in it)", async () => {
    const { page, onDone, close } = await show(viewer);
    await act(async () => { page.querySelector<HTMLFormElement>('[data-testid="run-options-sheet"]')!.requestSubmit(); });
    expect(onDone).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("a caller who may run changes them, with Reset, Cancel and Done", async () => {
    const { page, onDone } = await show(ada);
    for (const field of fields(page)) expect(field.matches(":disabled"), field.getAttribute("data-testid") ?? field.tagName).toBe(false);
    expect(page.textContent).not.toContain(COMPOSER_REFUSED_WORDS);
    expect(action(page, "Reset")).toBeDefined();
    expect(action(page, "Close")).toBeUndefined();
    await act(async () => { action(page, "Done")!.click(); });
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
