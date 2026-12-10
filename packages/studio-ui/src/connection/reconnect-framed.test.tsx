// Framed by a host (omega-embed/1, the Future AGI Studio tab), the no-key card says what to paste there, not "press o"
// (which opens Studio outside the host): the words site claims gates CP (activation-001, approvals 34ec96a8) and CP2
// (09813e0c) approved, used only when framed. Standalone the card is unchanged (reconnect.test.tsx).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./embed.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("./embed.js")>()), isEmbedded: () => true }));
const { ConnectionProvider } = await import("./ConnectionProvider.js");
const { StudioConnection } = await import("./connection.js");
const { ReconnectView } = await import("./ReconnectView.js");
const copy = await import("./reconnect-copy.js");

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const refused = () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: "no" } }), { status: 401 }));

afterEach(() => { vi.unstubAllGlobals(); });

describe("the reconnect card framed by a host", () => {
  it("says the gate-approved words, byte for byte", () => {
    expect([copy.EMBED_RECONNECT_TITLE, copy.EMBED_RECONNECT_BODY, copy.EMBED_OLD_KEY, copy.EMBED_KEY_PLACEHOLDER, copy.EMBED_KEY_LABEL]).toEqual([
      "Studio needs omega dev's key.",
      "Paste the key from this project's .omega/studio.key file. If omega dev printed an Open in Future AGI link for this server, you can paste that instead.",
      "omega dev did not accept that key. Paste this project's current Studio key or a link containing it.",
      "Paste the Studio key or an Open in Future AGI link",
      "The Studio key or an Open in Future AGI link"
    ]);
  });

  it("asks for the key or the Open in Future AGI link, with the matching field label and placeholder", async () => {
    vi.stubGlobal("fetch", vi.fn(refused));
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:4190" } });
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    await connection.probe();
    const html = renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>);
    expect(text(html)).toBe(`Studio ${copy.EMBED_RECONNECT_TITLE} ${copy.EMBED_RECONNECT_BODY} ${copy.EMBED_KEY_LABEL} Show Open ${copy.EMBED_MEMORY_LINE} Not running? Start it in your project: omega dev`);
    expect(html).toContain(`placeholder="${copy.EMBED_KEY_PLACEHOLDER}"`);
    expect(text(html)).not.toContain("Press o");
  });

  it("the standalone card keeps its own words", () => {
    expect(copy.RECONNECT_TITLE).toBe("This tab lost its connection to omega dev.");
    expect(copy.RECONNECT_BODY).toBe("Then open the link it prints, or paste it here. In a terminal running omega dev, pressing o opens Studio too.");
    expect(copy.DEV_KEY_FILE_LINE).toBe("omega dev keeps the Studio key in .omega/studio.key in the project, owner-only. Print the Studio key to paste here:");
    expect(copy.OLD_KEY).toBe("That key was not accepted. Check it and paste it again.");
  });
});
