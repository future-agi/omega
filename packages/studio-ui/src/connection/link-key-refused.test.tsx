// @vitest-environment jsdom
// A key omega serve refuses behind a project sign-in is said on the page whichever way it came: from a link opened in a tab with
// no key, from a link pasted into that tab's address bar, or typed. The key itself is shown and kept nowhere.
// omega dev's own Studio key is said the same way. The refusals are the servers' own (agent-server credential-refusal.ts
// PROJECT_IDENTITY_FIX, pinned in project-auth-identity-message.test.ts; studio request-gate.ts, pinned in key-refusal.test.ts).
// Deterministic component interactions with a stubbed fetch; the browser run is e2e/caller-link-signin.spec.ts.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { SERVE_TOKEN_META } from "./key-facts-copy.js";
import { followKeyLinks, linkKeyArrived } from "./key-links.js";
import {
  DEV_NO_KEY_TITLE,
  NEXT_STEP_ACCESS_KEY,
  REJECTED_KEY,
  SERVE_EMPTY,
  SERVE_TITLE,
  SIGNIN_OLD_KEY,
  SIGNIN_TITLE,
} from "./reconnect-copy.js";
import { ReconnectView } from "./ReconnectView.js";
import { forgetTokenIf, intakeToken, storeToken } from "./token.js";

const REFUSAL =
  "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.";
const REFUSED = `${SIGNIN_OLD_KEY} ${NEXT_STEP_ACCESS_KEY}`;
const KEY = "sk-nobody-9999";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement;
let stopLinks: (() => void) | undefined;

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  // omega serve names where it reads its token, so a tab with no key shows its card without asking first.
  document.head.innerHTML = `<meta name="${SERVE_TOKEN_META}" content="env">`;
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: "unauthorized", message: REFUSAL } }), {
          status: 401,
        }),
      ),
    ),
  );
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  stopLinks?.();
  stopLinks = undefined;
  document.head.innerHTML = "";
  vi.unstubAllGlobals();
});

/** The page opened at `hash`, wired as app/main.tsx wires it. */
async function open(hash: string): Promise<void> {
  window.history.replaceState(null, "", `/${hash}`);
  const { token } = intakeToken(window.location, window.history, sessionStorage);
  const connection = new StudioConnection(
    window.location.origin,
    token,
    (next) => storeToken(sessionStorage, next),
    undefined,
    (refused) => forgetTokenIf(sessionStorage, refused),
  );
  stopLinks = followKeyLinks(window, window.location, window.history, (next) => {
    linkKeyArrived(next, connection, () => undefined);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <ConnectionProvider connection={connection}>
        <ReconnectView overlay={false} />
      </ConnectionProvider>,
    ),
  );
}
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const title = () => host.querySelector("#gate-title")?.textContent;
const said = (words: string) =>
  vi.waitFor(async () => {
    await act(async () => {
      await Promise.resolve();
    });
    expect(find("gate-problem")?.textContent).toBe(words);
  });
async function type(value: string): Promise<void> {
  const field = find("gate-key") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function expectKeyNowhere(): void {
  expect(document.documentElement.outerHTML.includes(KEY), "in the page").toBe(false);
  expect(document.title.includes(KEY), "in the title").toBe(false);
  expect(window.location.href.includes(KEY), "in the address").toBe(false);
  expect(JSON.stringify({ ...sessionStorage }).includes(KEY), "kept for this tab").toBe(false);
}

describe("a key a project sign-in refuses", () => {
  it("from a link opened in a tab with no key: the sign-in card says it was not accepted, without the key", async () => {
    await open(`#t=${KEY}`);
    await said(REFUSED);
    expect(title()).toBe(SIGNIN_TITLE);
    expect(find("gate-problem")!.getAttribute("role")).toBe("alert");
    expectKeyNowhere();
  });

  it("typed into the card of a tab with no key: the same words, and the typed key stays in its masked field", async () => {
    await open("");
    await vi.waitFor(async () => {
      await act(async () => {
        await Promise.resolve();
      });
      expect(title()).toBe(SERVE_TITLE);
    });
    expect(find("gate-problem"), "nothing was tried yet").toBeNull();
    await type(KEY);
    await act(async () => {
      host.querySelector("form")!.requestSubmit();
    });
    await said(REFUSED);
    const field = find("gate-key") as HTMLInputElement;
    expect(field.value === KEY, "the typed key is kept").toBe(true);
    expect(field.type).toBe("password");
  });

  it.each([
    ["with something already typed", () => type("half a k")],
    [
      "after Open was pressed with an empty field",
      async () => {
        await act(async () => {
          host.querySelector("form")!.requestSubmit();
        });
        await said(SERVE_EMPTY);
      },
    ],
  ])(
    "from a link pasted into the address bar of that tab, %s: the same words",
    async (_how, before) => {
      await open("");
      await vi.waitFor(async () => {
        await act(async () => {
          await Promise.resolve();
        });
        expect(title()).toBe(SERVE_TITLE);
      });
      await before();
      window.history.replaceState(null, "", `/#t=${KEY}`);
      await act(async () => {
        window.dispatchEvent(new Event("hashchange"));
      });
      await said(REFUSED);
      expectKeyNowhere();
      await type("half a ke");
      expect(find("gate-problem"), "editing the field takes the words away").toBeNull();
    },
  );
});

describe("a key omega dev refuses", () => {
  it("from a link opened in a tab with no key: omega dev's key card says it was not accepted, without the key", async () => {
    document.head.innerHTML = "";
    const devKey = `${"Q".repeat(20)}_-${"z".repeat(21)}`;
    const message =
      "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, or in OMEGA_STUDIO_TOKEN.";
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code: "unauthorized", message } }), {
            status: 401,
          }),
        ),
      ),
    );
    await open(`#t=${devKey}`);
    await said(REJECTED_KEY);
    expect(title()).toBe(DEV_NO_KEY_TITLE);
    expect(document.documentElement.outerHTML.includes(devKey)).toBe(false);
    expect(window.location.href.includes(devKey)).toBe(false);
  });
});
