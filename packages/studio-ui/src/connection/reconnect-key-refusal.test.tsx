// The key card after an auth refusal (401), standalone: a tab opened from a printed `#t=<key>` link, or holding a key
// this server does not accept. It says the link needs the project's Studio key, names where the key is
// (.omega/studio.key, readable only by you, or OMEGA_STUDIO_TOKEN), and gives one command that prints a working link,
// with the key file and the command each in copyable code. It shows no key value. Framed by a host, the card keeps its
// own words (reconnect-framed.test.tsx); a server that does not answer keeps its card (reconnect.test.tsx).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";

const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const ORIGIN = "http://127.0.0.1:4191";
const COMMAND = `echo "${ORIGIN}/#t=$(cat .omega/studio.key)"`;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const refused = () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: "no" } }), { status: 401 }));

async function rendered(key: string | undefined): Promise<string> {
  vi.stubGlobal("fetch", vi.fn(refused));
  vi.stubGlobal("window", { location: { origin: ORIGIN } });
  const connection = new StudioConnection(ORIGIN, key);
  await connection.probe();
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>);
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("the key card after an auth refusal", () => {
  it("names the key file, OMEGA_STUDIO_TOKEN and one command that prints a working link, in copyable code, with no key value", async () => {
    for (const key of [undefined, KEY]) {
      const html = await rendered(key);
      expect(html).toContain(`data-gate="${key === undefined ? "no-token" : "rejected"}"`);
      expect(text(html)).toBe(
        "Studio This tab lost its connection to omega dev. This link needs this project's Studio key. " +
        "The Studio key is in .omega/studio.key in your project, readable only by you, or in OMEGA_STUDIO_TOKEN if you started omega dev with it. " +
        `To print a working link with the Studio key, run this in your project: ${COMMAND} ` +
        "Then open the link it prints, or paste it here. In a terminal running omega dev, pressing o opens Studio too. " +
        "The link omega dev printed Open Not running? Start it in your project: omega dev"
      );
      expect(html).toContain("<code>.omega/studio.key</code>");
      expect(html).toContain('data-testid="copy-key-file"');
      expect(html).toContain(`<code data-testid="link-command">${COMMAND.replace(/"/g, "&quot;")}</code>`);
      expect(html).toContain('data-testid="copy-link-command"');
      expect(html.match(/data-variant="primary"/g)).toHaveLength(1);
      expect(html).not.toContain(KEY);
    }
  });

  it("puts the three facts in the card's description, so a screen reader hears them with the title", async () => {
    const html = await rendered(undefined);
    const body = /<div id="gate-body"[^>]*>(.*?)<\/div>/s.exec(html)?.[1] ?? "";
    expect(text(body)).toContain("This link needs this project's Studio key.");
    expect(text(body)).toContain(".omega/studio.key");
    expect(text(body)).toContain("OMEGA_STUDIO_TOKEN");
    expect(text(body)).toContain(COMMAND);
  });
});
