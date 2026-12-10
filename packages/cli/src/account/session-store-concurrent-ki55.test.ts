import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaAccountStore } from "./session-store.js";

/** Known issue 55: overlapping saves to one session file must each finish, and leave one whole session. */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const session = (n: number) => ({ version: 1 as const, serverUrl: "https://account.example", token: new RedactedSecret(`token-${String(n)}`, "fixture"), accountId: `acct-${String(n)}`, email: `u${String(n)}@example.test`, loggedInAt: "2026-01-01T00:00:00Z" });

describe("OmegaAccountStore overlapping saves", () => {
  it("lets every save finish and leaves exactly one whole session and no temp file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-ki55-account-"));
    roots.push(dir);
    const a = new OmegaAccountStore({ dir, env: {} });
    const b = new OmegaAccountStore({ dir, env: {} });
    const results = await Promise.allSettled([a.save(session(1)), b.save(session(2)), a.save(session(3)), b.save(session(4)), a.save(session(5))]);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(0);
    const loaded = await a.load();
    expect(["acct-1", "acct-2", "acct-3", "acct-4", "acct-5"]).toContain(loaded?.accountId);
    expect(loaded?.token.reveal()).toBe(`token-${loaded?.accountId.slice(5)}`);
    expect(readdirSync(dir)).toEqual([path.basename(a.file)]);
  });
});
