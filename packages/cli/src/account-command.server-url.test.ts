import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { accountCommand } from "./account-command.js";
import { OmegaAccountStore } from "./account/session-store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function tempStore(): OmegaAccountStore {
  const root = mkdtempSync(path.join(tmpdir(), "omega-account-url-"));
  roots.push(root);
  return new OmegaAccountStore({ dir: root });
}

function collector(): { readonly stream: NodeJS.WritableStream; text(): string } {
  const chunks: string[] = [];
  return {
    stream: { write: (chunk: string) => (chunks.push(chunk), true) } as unknown as NodeJS.WritableStream,
    text: () => chunks.join("")
  };
}

/** A port that was just bound and released, so nothing is listening on it. */
async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

describe("omega account — unreachable server", () => {
  it("names the server URL and what should be there when login cannot connect (real fetch, closed port)", async () => {
    const serverUrl = await closedPortUrl();
    const out = collector();
    const err = collector();
    const code = await accountCommand(["login", "--server", serverUrl, "--email", "dev@example.com"], {
      stdout: out.stream,
      stderr: err.stream,
      env: {},
      store: tempStore()
    });
    expect(code).toBe(2);
    expect(err.text()).toContain(serverUrl);
    expect(err.text()).toContain("hosted Future AGI product");
    expect(err.text()).toContain("fetch failed");
  });

  it("names the DEFAULT server URL when neither --server nor OMEGA_SERVER_URL is set", async () => {
    const err = collector();
    const code = await accountCommand(["login", "--email", "dev@example.com"], {
      stdout: collector().stream,
      stderr: err.stream,
      env: {},
      store: tempStore(),
      fetch: async () => {
        // The shape undici rejects with when nothing listens: a TypeError whose cause is the socket error.
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
      }
    });
    expect(code).toBe(2);
    expect(err.text()).toContain("http://127.0.0.1:8796");
    expect(err.text()).toContain("hosted Future AGI product");
  });

  it("names the stored session's server when status cannot connect", async () => {
    const store = tempStore();
    await store.save({
      version: 1,
      serverUrl: "http://127.0.0.1:1",
      token: new RedactedSecret("omega_sess_test"),
      accountId: "acct-1",
      email: "dev@example.com",
      loggedInAt: "2026-09-23T00:00:00.000Z"
    });
    const err = collector();
    const code = await accountCommand(["status"], {
      stdout: collector().stream,
      stderr: err.stream,
      env: {},
      store,
      fetch: async () => {
        // The shape undici rejects with when nothing listens: a TypeError whose cause is the socket error.
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
      }
    });
    expect(code).toBe(2);
    expect(err.text()).toContain("http://127.0.0.1:1");
    expect(err.text()).toContain("hosted Future AGI product");
  });

  it("bare `omega account` prints the help (exit 0) instead of a status probe", async () => {
    const out = collector();
    const code = await accountCommand([], { stdout: out.stream, stderr: collector().stream, env: {}, store: tempStore() });
    expect(code).toBe(0);
    expect(out.text()).toContain("omega account login");
    expect(out.text()).not.toContain("Not signed in");
  });
});
