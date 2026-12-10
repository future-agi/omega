// Studio behind omega serve with project sign-in: a 401 that says the request carries no identity, and a 403 on opening, get a page in
// plain words (you are not signed in for this server, and how to sign in), never a blank or raw error.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
async function rendered(status: number, message: string, key: string | undefined): Promise<string> {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: status === 401 ? "unauthorized" : "forbidden", message } }), { status }))));
  vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:4190" } });
  const connection = new StudioConnection("http://127.0.0.1:4190", key);
  await connection.probe();
  return renderToStaticMarkup(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>);
}
afterEach(() => { vi.unstubAllGlobals(); });

describe("finding 5: opening a served Studio without a sign-in", () => {
  it("a 401 for no valid identity says you are not signed in to this server and how to sign in", async () => {
    const page = text(await rendered(401, "This request carries no valid identity for this agent server.", undefined));
    expect(page).toContain("You're not signed in to this server");
    expect(page).toMatch(/access key|sign in/i);
    expect(page).not.toMatch(/README|packages\//);
    expect(page).not.toContain("That key was not accepted");
    expect(page).not.toMatch(/omega dev/);
    expect(page).not.toContain("no valid identity");
  });

  it("a key the server did not accept says so in the same words", async () => {
    const page = text(await rendered(401, "This request carries no valid identity for this agent server.", "A".repeat(20) + "_-" + "b".repeat(21)));
    expect(page).toContain("You're not signed in to this server");
    // Said in place, before anything is pasted, and apart from "no key": without a key the card has no such line.
    expect(page).toContain("That access key was not accepted. Check it and paste it again. If it still fails, ask your operator for a new access key.");
    expect(page).not.toContain("A".repeat(20));
  });

  it("a 403 on opening says you are signed in without access, and who can give it", async () => {
    const page = text(await rendered(403, "Operation not permitted", "A".repeat(20) + "_-" + "b".repeat(21)));
    expect(page).toContain("This server did not give you access to Studio");
    expect(page).toMatch(/operator|admin/i);
    expect(page).not.toMatch(/Operation not permitted|isn't running/);
  });
});
