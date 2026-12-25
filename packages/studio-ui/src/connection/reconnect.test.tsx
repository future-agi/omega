// The reconnect page (STUDIO-10X §6.1) from real gate states: a tab with no key or an old one gets the paste card with
// one primary action; a server that does not answer gets "Studio isn't running on this port" with no button (the page
// asks every 2 s), or over a page already shown, the stopped banner; nothing promises a terminal key omega dev lacks.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import * as facts from "./key-facts-copy.js";
import * as copy from "./reconnect-copy.js";

const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function rendered(answer: () => Promise<Response>, overlay: boolean, key: string | undefined): Promise<string> {
  vi.stubGlobal("fetch", vi.fn(answer));
  vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:4190" } });
  const connection = new StudioConnection("http://127.0.0.1:4190", key);
  await connection.probe();
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={overlay} /></ConnectionProvider>);
}
const refused = () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: "no" } }), { status: 401 }));
const refusedBy = (message: string) => () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message } }), { status: 401 }));
// The words each server's own 401 carries (studio request-gate.ts; agent-server front-server.ts).
const DEV_REFUSAL = "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it.";
const SERVE_REFUSAL = "This request carries no valid bearer token for this agent server.";
const nothing = () => Promise.reject(new TypeError("fetch failed"));

afterEach(() => { vi.unstubAllGlobals(); });

describe("the reconnect page", () => {
  it("for a server that names itself omega dev: the card says to paste the link or key, with the key command, press o as an option, and the start command", async () => {
    for (const key of [undefined, KEY]) {
      const html = await rendered(refusedBy(DEV_REFUSAL), false, key);
      expect(html).toContain(`data-gate="${key === undefined ? "no-token" : "rejected"}"`);
      const problem = key === undefined ? "" : ` ${copy.OLD_KEY}`;
      expect(text(html)).toBe(`Studio ${copy.DEV_NO_KEY_TITLE} ${facts.KEY_NEEDED} ${facts.KEY_WHERE[0]} ${facts.STUDIO_KEY_FILE} ${facts.KEY_WHERE[1]} ` +
        `${facts.STUDIO_KEY_ENV} ${facts.KEY_WHERE[2]} ${facts.LINK_COMMAND_LEAD} ${facts.linkCommand("http://127.0.0.1:4190")} ${copy.DEV_NO_KEY_BODY} ` +
        `${copy.DEV_KEY_LABEL} Show Open${problem} ${copy.TAB_ONLY_LINE} ${copy.DEV_KEY_FILE_LINE} ${copy.KEY_COMMAND} ` +
        `${copy.PRESS_O_LINE} ${copy.OTHER_DEVICE_LINE} Not running? Start it in your project: omega dev`);
      expect(html.match(/data-variant="primary"/g)).toHaveLength(1);
      expect(html).toContain('type="password"');
    }
  });

  it("marks the neutral refusal with the exact gate state and masks the key field", async () => {
    for (const [key, gate] of [[undefined, "no-token"], [KEY, "rejected"]] as const) {
      const html = await rendered(refused, false, key);
      expect(html.match(/\sdata-gate="[^"]*"/g)).toEqual([` data-gate="${gate}"`]);
      const field = html.match(/<input\b[^>]*\sid="gate-key"[^>]*>/)?.[0];
      expect(field).toMatch(/\stype="password"(?=\s|\/?>)/);
    }
  });

  it("for a server that names itself omega serve: the card says to paste the server token, with no o key and no start command", async () => {
    for (const key of [undefined, KEY]) {
      const html = await rendered(refusedBy(SERVE_REFUSAL), false, key);
      expect(text(html)).toBe(`Studio ${copy.SERVE_TITLE} ${copy.SERVE_BODY} ${copy.SERVE_KEY_LABEL} Show Open${key === undefined ? "" : ` ${copy.SERVE_REJECTED} ${copy.NEXT_STEP_SERVER_TOKEN}`} ${copy.TAB_ONLY_LINE}`);
      expect(copy.SERVE_BODY).toBe("Paste the server token itself: the one your operator gave you, or the one omega serve wrote to the file given to --token-file. A sha256: digest is not the token.");
      expect(text(html)).not.toMatch(/press o|omega dev/i);
      expect(html).toContain(`placeholder="${copy.SERVE_KEY_PLACEHOLDER}"`);
    }
  });

  it("for a server that names nothing: its health answer names it, and omega dev's key card says where the key is, with the link command and the start command", async () => {
    // The refusal names no server and /health is refused too, so the card is omega dev's key card (reconnect-key-refusal.test.tsx).
    for (const key of [undefined, KEY]) {
      const html = await rendered(refused, false, key);
      expect(html).toContain('data-server="dev"');
      expect(text(html)).toBe(`Studio ${copy.DEV_NO_KEY_TITLE} ${facts.KEY_NEEDED} ${facts.KEY_WHERE[0]} ${facts.STUDIO_KEY_FILE} ${facts.KEY_WHERE[1]} ` +
        `${facts.STUDIO_KEY_ENV} ${facts.KEY_WHERE[2]} ${facts.LINK_COMMAND_LEAD} ${facts.linkCommand("http://127.0.0.1:4190")} ${copy.DEV_NO_KEY_BODY} ` +
        "The link omega dev printed Show Open Not running? Start it in your project: omega dev");
      expect(html).toContain('placeholder="Paste the link omega dev printed"');
      expect(text(html)).not.toMatch(/omega serve/i);
    }
  });

  it("a key the server refused says it was not accepted, and names no terminal key, unless the page knows it is omega dev", () => {
    expect(copy.REJECTED_KEY).toBe("That key was not accepted. Check it and paste it again.");
    // A project sign-in names its credential the access key throughout.
    expect(copy.SIGNIN_OLD_KEY).toBe("That access key was not accepted. Check it and paste it again.");
    // omega dev's card cannot tell an old key from one never issued either: the same neutral words.
    expect(copy.OLD_KEY).toBe(copy.REJECTED_KEY);
  });

  it("for a server that does not answer: says it is not running, with the command; it asks by itself, or now on Try again", async () => {
    const html = await rendered(nothing, false, KEY);
    expect(html).toContain('data-gate="unreachable"');
    expect(text(html)).toBe(`Studio ${copy.NOT_RUNNING_TITLE} ${copy.NOT_RUNNING_BODY} Try again now Start it: omega dev`);
    expect(html).not.toContain('data-variant="primary"');
  });

  it("over a page already shown, a server that stopped is a banner; a new key is the card over the page", async () => {
    // No server answered this page yet, so the banner names none (omega dev's words only on omega dev, tt8-server-aware-gate).
    expect(text(await rendered(nothing, true, KEY))).toBe(`${copy.NEUTRAL_STOPPED_BANNER} Try again now`);
    const over = await rendered(refused, true, KEY);
    expect(over).toContain("reconnect-overlay");
    // Over a page it is modal (App makes the header and view behind it inert); alone it is the page, not a dialog over one.
    expect(over).toContain('aria-modal="true"');
    expect(await rendered(refused, false, KEY)).not.toContain("aria-modal");
  });

  it("chooses its look from the gate; the terminal's o is named only where it helps: a tab without the current key", () => {
    expect(copy.reconnectLook("ready", true)).toBe("none");
    expect(copy.reconnectLook("checking", false)).toBe("connecting");
    expect(copy.reconnectLook("unreachable", true)).toBe("banner");
    expect(copy.reconnectLook("unreachable", false)).toBe("card");
    expect(copy.reconnectLook("rejected", true)).toBe("card");
    expect(copy.RECONNECT_POLL_MS).toBe(2_000);
    // omega dev in a terminal opens Studio with its current key on o (cli dev-keys-input.ts); output that is not a terminal
    // has no o, so the key card names the key file and a command first, and o after the paste field's words; omega dev opens
    // Studio on o only in its own terminal, so the key card also says so as one option, after the field.
    expect(copy.RECONNECT_BODY).toMatch(/In a terminal running omega dev, pressing o opens Studio too\.$/);
    expect(copy.RECONNECT_BODY).not.toMatch(/\bpress o\b/i);
    expect(copy.PRESS_O_LINE).toBe("Press o in the terminal running omega dev to open Studio again, or paste the link it printed here.");
    expect(copy.OLD_KEY).toBe("That key was not accepted. Check it and paste it again.");
    // A server that does not answer has no terminal to press o in: it says to start omega dev.
    for (const words of [copy.NOT_RUNNING_TITLE, copy.NOT_RUNNING_BODY, copy.STOPPED_BANNER]) expect(words).not.toMatch(/\bpress o\b/i);
    expect(copy.skewBody(["2.0"])).toContain("this omega dev speaks 2.0");
  });
});

describe("what the reconnect words promise", () => {
  it("the stopped banner says the page reconnects by itself (same port and per-project key); the key card and the not-running card promise no such thing", () => {
    for (const words of [copy.NOT_RUNNING_BODY, copy.RECONNECT_BODY]) {
      expect(words).not.toMatch(/by itself|reconnects|automatically|every 2 seconds/i);
    }
    expect(copy.STOPPED_BANNER).toMatch(/reconnects by itself/);
    expect(copy.STOPPED_BANNER).toBe("omega dev stopped. Restart it; this page reconnects by itself.");
    expect(copy.NOT_RUNNING_BODY).toBe("Start it in your project, then open the link it prints.");
  });
});

// A link or stored key that the server refuses says so, as a pasted wrong key does; a page with no key shows no error.
async function renderedAfterReady(second: () => Promise<Response>): Promise<string> {
  const ok = () => Promise.resolve(new Response(JSON.stringify({ supported: ["1.0"], server: { name: "omega dev" } }), { status: 200 }));
  let first = true;
  vi.stubGlobal("fetch", vi.fn(() => { if (first) { first = false; return ok(); } return second(); }));
  vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:4190" } });
  const connection = new StudioConnection("http://127.0.0.1:4190", KEY);
  await connection.probe();
  await connection.probe();
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>);
}

describe("the key page tells the truth about where the key comes from", () => {
  it("omega serve: says to paste the server token itself (not a digest the variable may hold) and names no Token line", async () => {
    const html = await rendered(refusedBy(SERVE_REFUSAL), false, undefined);
    const words = text(html);
    expect(words).not.toMatch(/Token line/i);
    expect(words).toContain("the server token");
    expect(words).toContain("--token-file");
    // OMEGA_SERVE_TOKEN may hold the token's sha256: digest (agent-server serve/token.ts), which signs nobody in: the card does not send people to it.
    expect(words).not.toContain("OMEGA_SERVE_TOKEN");
    expect(words).toContain("A sha256: digest is not the token.");
    expect(copy.SERVE_BODY).not.toMatch(/Token line/i);
  });

  it("omega serve: the card says where the token is in the same words for every refusal, and shows no path a refusal carries", async () => {
    // An omega serve that put its token file's path after its refusal: the page shows none of it.
    const withPath = `${SERVE_REFUSAL} omega serve reads it from the file given to --token-file: .omega/serve/token`;
    for (const key of [undefined, KEY]) {
      const plain = text(await rendered(refusedBy(SERVE_REFUSAL), false, key));
      const words = text(await rendered(refusedBy(withPath), false, key));
      expect(words).toBe(plain);
      expect(words).toBe(`Studio ${copy.SERVE_TITLE} ${copy.SERVE_BODY} ${copy.SERVE_KEY_LABEL} Show Open${key === undefined ? "" : ` ${copy.SERVE_REJECTED} ${copy.NEXT_STEP_SERVER_TOKEN}`} ${copy.TAB_ONLY_LINE}`);
      expect(words).not.toContain(".omega/serve/token");
    }
    expect(copy.SERVE_DIGEST_REFUSED).toBe("That is a sha256: digest, not the server token. Paste the token itself, as omega serve wrote it to the file given to --token-file.");
  });

  it("a link whose key is refused shows the not-accepted card on every server that names itself; no key shows none", async () => {
    const serve = text(await rendered(refusedBy(SERVE_REFUSAL), false, KEY));
    expect(serve).toContain(copy.SERVE_REJECTED);
    // A refusal that names no server shows omega dev's key card, which says a key was not accepted once a pasted one is refused.
    expect(await rendered(refused, false, KEY)).not.toContain("gate-problem");
    expect(text(await rendered(refusedBy(DEV_REFUSAL), false, KEY))).toContain(copy.OLD_KEY);
    for (const refusal of [refused, refusedBy(DEV_REFUSAL), refusedBy(SERVE_REFUSAL)]) {
      const html = await rendered(refusal, false, undefined);
      expect(html).not.toContain("gate-problem");
    }
  });
});

describe("omega dev's key page: a page that never had a key is not a lost connection", () => {
  it("no key: says how to get one (the printed link, .omega/studio.key owner-only and its command, press o) and not lost its connection", async () => {
    const words = text(await rendered(refusedBy(DEV_REFUSAL), false, undefined));
    expect(words).not.toContain("lost its connection");
    expect(words).toContain("cat .omega/studio.key");
    expect(words).toContain("Press o in the terminal running omega dev");
    expect(words).toContain(".omega/studio.key");
    expect(words).toMatch(/owner-only/);
    expect(words).not.toContain(KEY);
  });

  it("a key that never worked is refused: a neutral title and the not-accepted line; one that worked and stopped says it lost its connection", async () => {
    const never = text(await rendered(refusedBy(DEV_REFUSAL), false, KEY));
    expect(never).not.toContain("lost its connection");
    expect(never).toContain(copy.DEV_NO_KEY_TITLE);
    expect(never).toContain(".omega/studio.key");
    expect(never).not.toContain("earlier start");
    const lost = text(await renderedAfterReady(refusedBy(DEV_REFUSAL)));
    expect(lost).toContain(copy.RECONNECT_TITLE);
    expect(lost).toContain(".omega/studio.key");
    // The same on the card for a refusal that names no server.
    const unnamed = text(await renderedAfterReady(refused));
    expect(unnamed).toContain(copy.RECONNECT_TITLE);
    expect(unnamed).toContain(copy.RECONNECT_BODY);
  });
});
