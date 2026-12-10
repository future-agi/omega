// @vitest-environment jsdom
// A caller whose list refuses running (a viewer) is not handed a box that takes typing and then does nothing on Enter: every
// composer (Chat's message box, the story's Run composer and the ask box on a Home agent card) is read-only, its send control is
// off in the one refused look, and the composer says "Your role can't run agents or send messages" on a line of its own. A caller who may run
// types and sends as before. Deterministic component interactions in jsdom; not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer as ChatComposer } from "../chat/Composer.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { AgentCard } from "../home/AgentCard.js";
import { Composer as RunComposer } from "./Composer.js";
import { COMPOSER_REFUSED_WORDS } from "./composer-refusal.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });

const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "threads:create"] };

async function show(caller: StudioCaller): Promise<{ page: HTMLElement; sent: ReturnType<typeof vi.fn> }> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const sent = vi.fn(async () => true);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <section data-testid="chat-host">
      <ChatComposer title="Helper" answering={false} sending={false} problem={undefined} onSend={sent} onStop={() => undefined} />
    </section>
    <section data-testid="run-host">
      <RunComposer entryId="helper" agent="Helper" schema={null} messageAgent lastInput={undefined} phase={{ kind: "idle" }} onSend={sent} onCancel={() => undefined}
        onContinue={() => undefined} busy={false} problem={undefined} />
    </section>
    <section data-testid="card-host">
      <AgentCard entry={{ id: "helper", label: "Helper", kind: "agent" } as never} shape={{ kind: "text" }} purpose={undefined}
        examples={["Where is my order?"]} last={undefined} now={0} sending={false} onAsk={sent} onOpen={() => undefined} />
    </section>
  </ConnectionProvider>));
  return { page: host, sent };
}
const q = <T extends Element>(page: ParentNode, selector: string) => page.querySelector<T>(selector)!;
const FIELDS = [["chat-host", "chat-input", "chat-send"], ["run-host", "composer-message", "run-submit"], ["card-host", "ask-box", "ask-send"]] as const;

describe("a caller whose list refuses running gets read-only composers that say why", () => {
  it("each composer's field is read-only, its send control is off, and it says the reason on a line of its own", async () => {
    const { page } = await show(viewer);
    for (const [where, fieldId, sendId] of FIELDS) {
      const area = q(page, `[data-testid="${where}"]`);
      const field = q<HTMLInputElement | HTMLTextAreaElement>(area, `[data-testid="${fieldId}"]`);
      expect(field.readOnly, fieldId).toBe(true);
      expect(field.getAttribute("aria-readonly"), fieldId).toBe("true");
      const send = q<HTMLButtonElement>(area, `[data-testid="${sendId}"]`);
      expect(send.disabled, sendId).toBe(true);
      expect(send.dataset.refused, sendId).toBe("true");
      const lines = [...area.querySelectorAll<HTMLElement>("p")].filter((line) => line.textContent === COMPOSER_REFUSED_WORDS);
      expect(lines, `${where} says why on its own line`).toHaveLength(1);
      // The field names the line that says why, so a screen reader hears it with the field.
      const described = (field.getAttribute("aria-describedby") ?? "").split(" ");
      expect(described.some((id) => id !== "" && document.getElementById(id)?.textContent?.includes(COMPOSER_REFUSED_WORDS)), fieldId).toBe(true);
    }
    expect(COMPOSER_REFUSED_WORDS).toBe("Your role can't run agents or send messages");
  });
  it("Enter in a read-only composer sends nothing", async () => {
    const { page, sent } = await show(viewer);
    for (const [, fieldId] of FIELDS) {
      const field = q<HTMLElement>(page, `[data-testid="${fieldId}"]`);
      await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    }
    expect(sent).not.toHaveBeenCalled();
  });
  it("a caller who may run gets fields that take typing and a Send that is on", async () => {
    const { page } = await show(ada);
    for (const [where, fieldId, sendId] of FIELDS) {
      const area = q(page, `[data-testid="${where}"]`);
      const field = q<HTMLInputElement | HTMLTextAreaElement>(area, `[data-testid="${fieldId}"]`);
      expect(field.readOnly, fieldId).toBe(false);
      expect(field.hasAttribute("aria-readonly"), fieldId).toBe(false);
      const send = q<HTMLButtonElement>(area, `[data-testid="${sendId}"]`);
      expect(send.dataset.refused, sendId).toBeUndefined();
      expect(area.textContent).not.toContain(COMPOSER_REFUSED_WORDS);
    }
  });
});

describe("the refused look of a composer's send control and the transcript's Edit and Retry", () => {
  const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  it("a refused send control is greyed with a not-allowed cursor, never the busy progress cursor or the active purple", () => {
    expect(css("./input.css")).toMatch(/\.composer \.button\[data-refused="true"\][^{]*\{[^}]*cursor: not-allowed;[^}]*background: var\(--surface-2\)/);
    expect(css("../chat/chat.css")).toMatch(/\.chat-composer \.button\[data-refused="true"\][^{]*\{[^}]*cursor: not-allowed;[^}]*background: var\(--surface-2\)/);
    expect(css("../home/home.css")).toMatch(/\.ask-send\[data-refused="true"\][^{]*\{[^}]*color: var\(--muted\);[^}]*cursor: not-allowed/);
  });
  it("a disabled Edit or Retry in the transcript is greyed with a not-allowed cursor and no hover highlight", () => {
    expect(css("../chat/chat.css")).toMatch(/\.chat-action:disabled[^{]*\{[^}]*color: var\(--muted\);[^}]*cursor: not-allowed/);
  });
});
