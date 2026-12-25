// @vitest-environment jsdom
// A refused key behind a sign-in server is one clear card: the same not-accepted words in an error alert at normal text size,
// whether the key was typed or came in a #t= link; a typed key stays in its masked field; an empty submit asks for the access key.
// Deterministic component interactions with a stubbed fetch; not browser evidence. The refusal's words are read from the
// server's file that says them, so a change of them shows here.
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import { NEXT_STEP_ACCESS_KEY, SIGNIN_OLD_KEY } from "./reconnect-copy.js";

const REFUSED = `${SIGNIN_OLD_KEY} ${NEXT_STEP_ACCESS_KEY}`;

const SIGNIN_REFUSAL = /PROJECT_IDENTITY_FIX = "([^"]+)"/.exec(readFileSync(path.resolve("../agent-server/src/serve/auth/credential-refusal.ts"), "utf8"))?.[1] ?? "";
const WRONG_KEY = "sk-wrong-0002";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function show(key: string | undefined): Promise<HTMLElement> {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: SIGNIN_REFUSAL } }), { status: 401 }))));
  const connection = new StudioConnection("http://127.0.0.1:4190", key);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
  await settle();
  return host;
}
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function submit(page: HTMLElement, value: string): Promise<void> {
  await act(async () => type(page.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!, value));
  await act(async () => { page.querySelector<HTMLFormElement>(".reconnect-form")!.requestSubmit(); });
  await settle(); await settle();
}

/** The refused-key card: one error alert, not the small grey line under the field. */
function expectRefusedCard(page: HTMLElement, words: string): void {
  const problems = page.querySelectorAll('[data-testid="gate-problem"]');
  expect(problems).toHaveLength(1);
  const problem = problems[0] as HTMLElement;
  expect(problem.getAttribute("role")).toBe("alert");
  expect(problem.textContent).toBe(words);
  expect(problem.classList.contains("reconnect-problem"), "the card's own error style").toBe(true);
  expect(problem.classList.contains("form-problem"), "not the 13 px grey line").toBe(false);
  expect(page.querySelector('[data-testid="gate-key"]')!.getAttribute("aria-describedby")).toBe(problem.id);
}

describe("a refused key behind a sign-in server", () => {
  it("is one clear not-accepted card, typed or from a #t= link; a typed key stays in its masked field; an empty submit asks for the access key", async () => {
    // Typed: the card shows, and the typed key stays in its masked field.
    let page = await show(undefined);
    expect(page.querySelector('[data-testid="gate-problem"]')).toBeNull();
    await submit(page, WRONG_KEY);
    expectRefusedCard(page, REFUSED);
    const field = page.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!;
    expect(field.type).toBe("password");
    expect(field.value === WRONG_KEY, "the typed key is kept").toBe(true);
    act(() => root?.unmount()); host?.remove();

    // From a #t= link: the same card, with the same words.
    page = await show(WRONG_KEY);
    expectRefusedCard(page, REFUSED);
    act(() => root?.unmount()); host?.remove();

    // An empty or whitespace submit asks for the access key first.
    for (const value of ["", "   "]) {
      page = await show(undefined);
      await submit(page, value);
      expect(page.querySelector('[data-testid="gate-problem"]')!.textContent).toBe("Paste your access key first.");
      act(() => root?.unmount()); host?.remove();
    }

    // The card's error style is the one key-problem look (KeyProblem, RefusedNote.tsx): the error colour at one text size, 14 px, here and in the popover (not the 13 px grey line).
    const css = readFileSync(path.resolve("src/connection/reconnect.css"), "utf8");
    const rule = /\.key-problem\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/color:\s*var\(--error\)/);
    expect(rule).toMatch(/font-size:\s*14px/);
  });
});
