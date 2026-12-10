// A copied or shared page link carries a key only as omega dev prints its own: the 43-character dev key, on a page omega dev
// answered. Behind omega serve an app key ("sk-ada-0001") or the server token stays out of every link this page builds, so a
// pasted link never hands the copier's sign-in to whoever opens it. Deterministic, no browser.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { copyLinkWords } from "../story/TurnMenu.js";
import { StudioConnection } from "./connection.js";

const BASE = "http://127.0.0.1:4191";
const DEV_KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const info = (name: "omega dev" | "omega serve"): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024 }, caller: null
}) as unknown as StudioInfo;

async function signedIn(key: string, server: "omega dev" | "omega serve"): Promise<StudioConnection> {
  const connection = new StudioConnection(BASE, key);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(server));
  await connection.probe();
  expect(connection.gate.kind).toBe("ready");
  return connection;
}
afterEach(() => { vi.restoreAllMocks(); });

describe("a copied page link and the key", () => {
  it("signed in with an app key: the link is the route alone, with no t=", async () => {
    const connection = await signedIn("sk-ada-0001", "omega serve");
    const link = connection.pageLink("#/t/thread_1?run=run_2");
    expect(link).toBe(`${BASE}/#/t/thread_1?run=run_2`);
    expect(link).not.toContain("t=sk");
    expect(link).not.toContain("sk-ada-0001");
    expect(connection.linkCarriesKey).toBe(false);
    expect(copyLinkWords(link).label).toBe("Copy link to this turn");
  });

  it("omega serve's server token, even one in omega dev's 43-character shape, stays out of the link", async () => {
    const connection = await signedIn(DEV_KEY, "omega serve");
    expect(connection.pageLink("#/e/support")).toBe(`${BASE}/#/e/support`);
  });

  it("omega dev's own key on a page omega dev answered: the local access link omega dev prints", async () => {
    const connection = await signedIn(DEV_KEY, "omega dev");
    expect(connection.pageLink("#/e/support")).toBe(`${BASE}/#t=${DEV_KEY}&/e/support`);
    expect(connection.linkCarriesKey).toBe(true);
  });

  it("before any server answered, no key goes in a link", () => {
    expect(new StudioConnection(BASE, DEV_KEY).pageLink("#/e/support")).toBe(`${BASE}/#/e/support`);
  });
});
