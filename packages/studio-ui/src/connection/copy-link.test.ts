// What a copied turn link carries, and what its menu item says (STUDIO-10X P08; J07 A06 / A27 precision). Standalone,
// the link carries this project's key (it opens the same view in another tab), so the item names it as a local access
// link, not a view-only or public one. Framed by a host, the page holds its key in memory only and copies the plain link,
// as pageLink's contract says, even after the host handed the key over.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { copyLinkWords } from "../story/TurnMenu.js";
import { StudioConnection } from "./connection.js";
import { startEmbedChild, type EmbedChild, type EmbedWindow } from "./embed.js";

const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const BASE = "http://127.0.0.1:4191";
const APP = "https://app.futureagi.com";
let child: EmbedChild | undefined;
afterEach(() => { child?.stop(); child = undefined; vi.restoreAllMocks(); });

/** A connection omega dev answered (only omega dev's own key goes in a copied link). */
async function devConnection(): Promise<StudioConnection> {
  const connection = new StudioConnection(BASE, KEY);
  vi.spyOn(connection.api, "info").mockResolvedValue({ protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "0.0.1" } } as unknown as StudioInfo);
  await connection.probe();
  return connection;
}

function framedWindow(): EmbedWindow {
  return {
    parent: { postMessage: () => undefined },
    location: { search: "?embed=1" },
    document: { querySelector: () => ({ getAttribute: () => APP }) },
    addEventListener: () => undefined, removeEventListener: () => undefined,
    setInterval: () => 1, clearInterval: () => undefined
  } as unknown as EmbedWindow;
}

describe("a copied turn link", () => {
  it("standalone on omega dev: carries the key, and the item says it is a local access link", async () => {
    const link = (await devConnection()).pageLink("#/t/thread_1?run=run_2");
    expect(link).toBe(`${BASE}/#t=${KEY}&/t/thread_1?run=run_2`);
    const words = copyLinkWords(link);
    expect(words.label).toBe("Copy local access link");
    expect(words.title).toMatch(/this project's key/);
    expect(words.title).toMatch(/not a view-only or public link/i);
    expect(words.copied).toBe("Local access link copied");
  });

  it("framed: the plain link, even with the key its host handed over, and the ordinary words", async () => {
    const connection = await devConnection();
    child = startEmbedChild(framedWindow(), [APP], { onKey: () => undefined, onNavigate: () => undefined, onTheme: () => undefined });
    const link = connection.pageLink("#/t/thread_1?run=run_2");
    expect(link).toBe(`${BASE}/#/t/thread_1?run=run_2`);
    expect(link).not.toContain(KEY);
    expect(copyLinkWords(link)).toMatchObject({ label: "Copy link to this turn", copied: "Link copied" });
  });
});
