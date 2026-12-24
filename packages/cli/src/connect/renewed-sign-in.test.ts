import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConnectBackend } from "./backend.js";
import { RedactedSecret } from "./redacted-secret.js";
import { holdUnsavedSignIn, showUnsavedSignIn } from "./renewed-sign-in.js";
import { type ConnectVendor, OmegaConnectStore } from "./store.js";

/** A vendor takes a refresh token once. What it gave instead must not be lost without a word when it cannot be saved. */

let readOnly = false;
/** The new file can be made and written, but it does not get its place: as on a disk that is full. */
let full = false;
const noSpace = () =>
  Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
const refused = () => Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const access: typeof real.access = async (...args) => {
    if (readOnly) throw refused();
    await real.access(...args);
  };
  const rename: typeof real.rename = async (...args) => {
    if (full) throw noSpace();
    await real.rename(...args);
  };
  return { ...real, access, rename };
});
vi.mock("./core-file-lock.js", async (original) => {
  const real = await original<typeof import("./core-file-lock.js")>();
  const withFileLock: typeof real.withFileLock = async (...args) => {
    if (readOnly) throw refused();
    return await real.withFileLock(...args);
  };
  const renameWithRetry: typeof real.renameWithRetry = async (...args) => {
    if (full) throw noSpace();
    await real.renameWithRetry(...args);
  };
  return { ...real, withFileLock, renameWithRetry };
});

let home = "";
let said: string[] = [];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-renewed-sign-in-"));
  readOnly = false;
  full = false;
  said = [];
  holdUnsavedSignIn();
  showUnsavedSignIn((line) => said.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

/** A vendor that takes each refresh token once and accepts only the newest access token. */
function vendorServer(options: { readonly keepsRefreshToken?: boolean } = {}) {
  const used: string[] = [];
  const authorized: string[] = [];
  let round = 0;
  let newest = "access-0";
  let next = "refresh-0";
  const json = (status: number, body: object) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const answer = (async (url: string | URL | Request, init?: RequestInit) => {
    const address = String(url instanceof Request ? url.url : url);
    if (address.includes("oauth") && address.includes("token")) {
      const body = String(init?.body);
      const token = /refresh-\d+/u.exec(body)?.[0] ?? "";
      used.push(token);
      if (token !== next) return json(400, { error: "invalid_grant" });
      round += 1;
      newest = `access-${round}`;
      if (options.keepsRefreshToken !== true) next = `refresh-${round}`;
      return json(200, {
        access_token: newest,
        expires_in: 3600,
        ...(options.keepsRefreshToken === true ? {} : { refresh_token: next }),
      });
    }
    const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
    if (token !== newest) return json(401, { error: { message: "expired" } });
    authorized.push(token);
    if (!address.includes("/responses"))
      return json(200, { id: "r", choices: [{ message: { role: "assistant", content: "ok" } }] });
    const event = (value: { readonly type: string }) =>
      `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
    const item = {
      type: "message",
      id: "m",
      role: "assistant",
      content: [{ type: "output_text", text: "ok" }],
    };
    return new Response(
      event({ type: "response.output_item.done", item } as { type: string }) +
        event({
          type: "response.completed",
          response: { id: "r", status: "completed", output: [item], usage: {} },
        } as { type: string }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  /** The sign-in ran out: the vendor takes no token it gave before. */
  const expire = () => {
    newest = "none";
  };
  return { answer, used, authorized, expire };
}

async function signedIn(vendor: ConnectVendor, expiresAt: number) {
  const store = new OmegaConnectStore({ dir: home, env: {} });
  await store.setCredential({
    vendor,
    authMode: "oauth",
    secret: new RedactedSecret("access-0", "test"),
    refreshToken: new RedactedSecret("refresh-0", "test"),
    expiresAt,
    source: "login",
    ...(vendor === "openai" ? { meta: { chatgptAccountId: "account" } } : {}),
  });
  return store;
}
const saved = () => readFileSync(path.join(home, "connect.json"), "utf8");

async function start(vendor: ConnectVendor, fetchImpl: typeof fetch) {
  const store = new OmegaConnectStore({ dir: home, env: {} });
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: home };
  const chat = await resolveConnectBackend({ vendor, store, env, fetch: fetchImpl });
  if (!chat.ok) throw new Error(chat.reason);
  const request = {
    agent: { id: "a", name: "a", instructions: "", model: chat.model },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  } as unknown as ModelRequest;
  return () => chat.provider.generate(request);
}

const HOUR = 3_600_000;

describe("a renewed sign-in that cannot be saved", () => {
  it.each([
    { vendor: "xai", label: "xAI" },
    { vendor: "openai", label: "OpenAI" },
  ] as const)(
    "$vendor: says so once, goes on with it, also with a provider built again, and saves it when it can",
    async ({ vendor, label }) => {
      const server = vendorServer();
      await signedIn(vendor, Date.now() - HOUR);
      const before = saved();
      server.expire();
      readOnly = true;
      const ask = await start(vendor, server.answer);
      await ask();
      expect(server.authorized).toEqual(["access-1"]);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(
        `The renewed ${label} sign-in could not be saved in ${path.join(home, "connect.json")}: the file system is read-only.`,
      );
      expect(said[0]).toContain("the next start asks you to sign in again");
      expect(said[0]).not.toMatch(/access-|refresh-/u);
      expect(saved()).toBe(before);

      // `/model` away and back reads the file, which still has the used token.
      const again = await start(vendor, server.answer);
      await again();
      expect(server.used).toEqual(["refresh-0"]);

      // It runs out once more in the same chat.
      server.expire();
      await again();
      expect(server.used).toEqual(["refresh-0", "refresh-1"]);
      expect(server.authorized).toEqual(["access-1", "access-1", "access-2"]);
      expect(said).toHaveLength(1);

      readOnly = false;
      await again();
      expect(saved()).toContain("refresh-2");
      expect(saved()).not.toContain("refresh-0");
      expect(said).toHaveLength(1);
    },
  );

  it.each(["xai", "openai"] as const)(
    "%s: also when an earlier renewal in the same chat was saved",
    async (vendor) => {
      const server = vendorServer();
      await signedIn(vendor, Date.now() - HOUR);
      server.expire();
      const ask = await start(vendor, server.answer);
      await ask();
      expect(saved()).toContain("refresh-1");
      expect(said).toEqual([]);
      readOnly = true;
      server.expire();
      await ask();
      expect(said).toHaveLength(1);
      const again = await start(vendor, server.answer);
      await again();
      expect(server.used).toEqual(["refresh-0", "refresh-1"]);
      readOnly = false;
      await again();
      expect(saved()).toContain("refresh-2");
      await (await start(vendor, server.answer))();
      expect(server.used).toEqual(["refresh-0", "refresh-1"]);
    },
  );

  it("saves it after a full disk has space again, and leaves no half-made file with tokens", async () => {
    const server = vendorServer();
    const store = await signedIn("xai", Date.now() - HOUR);
    server.expire();
    full = true;
    const ask = await start("xai", server.answer);
    await ask();
    expect(said.map((line) => line.includes("no space left on the device"))).toEqual([true]);
    expect(readdirSync(home)).toEqual(["connect.json"]);
    full = false;
    await ask();
    expect(saved()).toContain("refresh-1");
    expect((await store.load()).credentials.xai?.refreshToken?.reveal()).toBe("refresh-1");
  });

  it("names providers.json for an account that is saved there", async () => {
    const file = path.join(home, "providers.json");
    const account = { id: "one", providerId: "xai", label: "one", authMethod: "oauth" };
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        accounts: [
          { ...account, scope: "local", createdAt: new Date(0).toISOString(), status: "active" },
        ],
        defaults: { xai: "one" },
        secrets: {
          one: {
            kind: "oauth",
            access: "access-0",
            refresh: "refresh-0",
            expiresAt: Date.now() - HOUR,
          },
        },
      }),
    );
    chmodSync(file, 0o600);
    const server = vendorServer();
    server.expire();
    readOnly = true;
    const ask = await start("xai", server.answer);
    await ask();
    expect(server.authorized).toEqual(["access-1"]);
    expect(said.map((line) => line.includes(`in ${file}: `))).toEqual([true]);
    readOnly = false;
    full = true;
    await ask();
    expect(readdirSync(home)).toEqual(["providers.json"]);
    full = false;
    await ask();
    expect(readFileSync(file, "utf8")).toContain("refresh-1");
  });

  it("says nothing when the vendor lets the saved refresh token be used again: the next start needs no sign-in", async () => {
    const server = vendorServer({ keepsRefreshToken: true });
    await signedIn("xai", Date.now() - HOUR);
    server.expire();
    readOnly = true;
    await (await start("xai", server.answer))();
    expect(server.authorized).toEqual(["access-1"]);
    expect(said).toEqual([]);
  });

  it("does not use up the saved sign-in while the present one is still good", async () => {
    const server = vendorServer();
    await signedIn("xai", Date.now() + 30_000); // renewed ahead of time in its last minute
    readOnly = true;
    await (await start("xai", server.answer))();
    expect([server.used, server.authorized, said]).toEqual([[], ["access-0"], []]);
    readOnly = false;
    await (await start("xai", server.answer))();
    expect(server.used).toEqual(["refresh-0"]);
    expect(saved()).toContain("refresh-1");
  });

  it("goes to stderr in a script, and waits for the full screen in one", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const lines = () => stderr.mock.calls.map(([text]) => String(text)).join("");
    for (const screen of [false, true]) {
      const server = vendorServer();
      await signedIn("xai", Date.now() - HOUR);
      server.expire();
      holdUnsavedSignIn();
      if (!screen) showUnsavedSignIn();
      stderr.mockClear();
      readOnly = true;
      const ask = await start("xai", server.answer);
      await ask();
      if (screen) {
        expect(lines()).toBe("");
        showUnsavedSignIn((line) => said.push(line));
        expect(said).toHaveLength(1);
      } else {
        expect(lines()).toMatch(/^omega: The renewed xAI sign-in could not be saved in .*\n$/u);
      }
      readOnly = false;
      await ask();
    }
    expect(stdout).not.toHaveBeenCalled();
  });
});
