// @vitest-environment jsdom
// omega dev's locked page offers ways back in that work without a terminal on this machine: a copyable command that prints
// the Studio key (cat .omega/studio.key) beside the key file's name, a line for another device, "press o" said as one option
// only where omega dev runs in that terminal, a phone-short placeholder, and an empty submit that asks for what the field asks for.
// Deterministic component interactions with a stubbed fetch; not browser evidence.
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";

const DEV_REFUSAL = "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it.";
const KEY = "A".repeat(20) + "_-" + "b".repeat(21);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const done = () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; };
afterEach(() => { done(); vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function devGate(key: string | undefined): Promise<HTMLElement> {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: DEV_REFUSAL } }), { status: 401 }))));
  const connection = new StudioConnection("http://127.0.0.1:4190", key);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
  await settle();
  return host;
}
const words = (element: Element | null | undefined) => (element?.textContent ?? "").replace(/\s+/g, " ").trim();

describe("omega dev's locked page", () => {
  it("offers a copyable command that prints the Studio key, beside the key file's name", async () => {
    for (const key of [undefined, KEY]) {
      const page = await devGate(key);
      const copy = page.querySelector<HTMLButtonElement>('[data-testid="copy-key-command"]');
      expect(copy, "a copy chip for the command").not.toBeNull();
      expect(copy!.getAttribute("aria-label")).toBe("Copy cat .omega/studio.key");
      const line = copy!.closest("p");
      expect(line!.querySelector("code")?.textContent).toBe("cat .omega/studio.key");
      expect(words(line)).toContain(".omega/studio.key in the project, owner-only");
      expect(words(line)).toContain("Print the Studio key");
      done();
    }
  });

  it("says press o as one option after the field, adds a line for another device, and keeps Not running? omega dev", async () => {
    const page = await devGate(undefined);
    const body = words(page.querySelector("#gate-body"));
    expect(body).not.toMatch(/press o/i);
    const all = words(page);
    expect(all).toContain("Press o in the terminal running omega dev to open Studio again, or paste the link it printed here.");
    expect(all).toContain("On another device? Paste the link omega dev printed, or the Studio key, here.");
    // The o line and the device line come after the field, as options; the start line stays last.
    const form = page.querySelector(".reconnect-form")!;
    const oLine = [...page.querySelectorAll("p")].find((item) => /press o/i.test(item.textContent ?? ""))!;
    expect(form.compareDocumentPosition(oLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const last = [...page.querySelectorAll("p")].at(-1)!;
    expect([...last.children].map(words).join(" ")).toBe("Not running? Start it in your project: omega dev");
  });

  it("has a placeholder short enough for a phone, and an empty submit asks for what the field asks for", async () => {
    const page = await devGate(undefined);
    const field = page.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!;
    expect(field.getAttribute("placeholder")).toBe("Studio link or key");
    await act(async () => { page.querySelector<HTMLFormElement>(".reconnect-form")!.requestSubmit(); });
    await settle();
    expect(words(page.querySelector('[data-testid="gate-problem"]'))).toBe("Paste the Studio link or key first.");
  });

  it("balances the heading's lines, so a phone does not leave one word alone on the last line", () => {
    const css = readFileSync(path.resolve("src/connection/reconnect.css"), "utf8");
    const rule = /\.reconnect-title\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/text-wrap:\s*balance/);
  });
});
