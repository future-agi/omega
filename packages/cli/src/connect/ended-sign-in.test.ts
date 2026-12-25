import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveConnectBackend } from "./backend.js";
import { providerCredential } from "./provider-credential.js";
import { RedactedSecret } from "./redacted-secret.js";
import { asNewSignIn } from "./shared-renewal.js";
import { type ConnectCredential, OmegaConnectStore } from "./store.js";

const VENDORS = ["anthropic", "openai"] as const;
type Vendor = (typeof VENDORS)[number];
const signIn = (vendor: Vendor, name = "fixture"): ConnectCredential =>
  asNewSignIn({
    vendor,
    authMode: "oauth",
    secret: new RedactedSecret(`${name}-access`, "test"),
    refreshToken: new RedactedSecret(`${name}-refresh`, "test"),
    source: "login",
    meta: vendor === "openai" ? { chatgptAccountId: "acct-1" } : {},
  });

let home: string;
beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-ended-sign-in-"));
  for (const vendor of VENDORS) await store().setCredential(signIn(vendor));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const store = () => new OmegaConnectStore({ dir: home });

/** What the chat knows about a sign-in after the provider refused its token and `renew` answered the renewal. */
async function refused(renew: () => Response, vendor: Vendor = "anthropic") {
  const fetch = (async (_url: unknown, init?: RequestInit) =>
    String(init?.body).includes("refresh_token")
      ? renew()
      : Response.json(
          { error: { message: "expired" } },
          { status: 401 },
        )) as typeof globalThis.fetch;
  const env = { OMEGA_HOME: home };
  const chat = await resolveConnectBackend({ vendor, env, store: store(), fetch });
  if (!chat.ok) throw new Error(chat.reason);
  const request = {
    agent: { id: "chat", name: "chat", instructions: "" },
    messages: [{ role: "user", content: "hello" }],
    tools: [],
  } as unknown as ModelRequest;
  await expect(chat.provider.generate(request)).rejects.toThrow("401");
  return providerCredential(chat.provider)!;
}

/** A renewal that OpenAI answers with a token of another account. */
const otherAccount = (): Response => {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-2" } };
  const id_token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  return Response.json({ access_token: "other-access", refresh_token: "other-refresh", id_token });
};

describe.each(VENDORS)("a sign-in at %s whose token the provider refused", (vendor) => {
  it.each([
    [
      "a lost connection",
      true,
      () => {
        throw new TypeError("fetch failed");
      },
    ],
    [
      "a time-out",
      true,
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ],
    ["a busy server", true, () => new Response("busy", { status: 503 })],
    [
      "a server in trouble that answers in JSON",
      true,
      () => Response.json({ error: "temporarily_unavailable" }, { status: 400 }),
    ],
    ["the page of a proxy", true, () => new Response("<html>Blocked</html>", { status: 403 })],
    ["a broken answer", true, () => new Response("<html>Hello</html>")],
    ["an answer without a token", true, () => Response.json({})],
    ["a refusal", false, () => Response.json({ error: "invalid_grant" }, { status: 400 })],
  ])("knows whether its renewal was answered: %s", async (_, isCutOff, renew: () => Response) => {
    expect((await refused(renew, vendor)).renewalCutOff?.()).toBe(isCutOff);
  });

  it("is noted only while it is the one that is saved, and a newer one takes its place", async () => {
    const sent = await refused(
      () => Response.json({ error: "invalid_grant" }, { status: 400 }),
      vendor,
    );
    expect(await sent.hasNewer?.()).toBe(false);
    expect(await sent.held()).toBe(true);

    // Another window signs in again, to the same account.
    await store().setCredential(signIn(vendor, "newer"));
    expect(await sent.markEnded?.({ why: "revoked" })).toBe(false);
    expect((await store().load()).credentials[vendor]).not.toHaveProperty("ended");
    expect(await sent.hasNewer?.()).toBe(true);
    expect(await sent.held()).toBe(false);
  });

  it("stays the same one after a renewal in another window", async () => {
    const sent = await refused(() => new Response("busy", { status: 503 }), vendor);
    const saved = (await store().load()).credentials[vendor]!;
    const secret = new RedactedSecret("renewed-access", "test");
    await store().setCredential({ ...saved, secret });
    expect(await sent.hasNewer?.()).toBe(false);
    expect(await sent.markEnded?.({ why: "revoked" })).toBe(true);
  });
});

describe("a sign-in whose token the provider refused", () => {
  it("has ended when the renewal answers for another account", async () => {
    expect((await refused(otherAccount, "openai")).renewalCutOff?.()).toBe(false);
  });

  it("is noted in the store, and the next chat finds the note", async () => {
    const sent = await refused(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(sent.ended).toBeUndefined();
    expect(await sent.markEnded?.({ why: "expired" })).toBe(true);
    const chat = await resolveConnectBackend({
      vendor: "anthropic",
      env: { OMEGA_HOME: home },
      store: store(),
    });
    expect(chat.ok && providerCredential(chat.provider)?.ended).toEqual({ why: "expired" });
  });
});
