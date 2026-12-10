import { StudioClientError } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { EXPIRY_CHOICES, fullLink, isLoopbackOrigin, REVOKE_WORDS, SHARE_OFF_WORDS, SHARE_RUNNING_WORDS, SHARE_WARNING, shareProblem } from "./share-words.js";

describe("share words", () => {
  it("says what a link shows, in the words the owner chose", () => {
    expect(SHARE_WARNING).toBe("Anyone with this link can see this run's input, its answer and its steps, until it expires or you revoke it.");
    expect(SHARE_OFF_WORDS).toBe("Sharing is turned off on this server.");
    expect(SHARE_RUNNING_WORDS).toBe("Share opens when the run finishes.");
    expect(REVOKE_WORDS).toContain("This link has expired or was revoked");
  });

  it("offers only expiries the server allows: whole days from 1 to 90", () => {
    expect(EXPIRY_CHOICES.length).toBeGreaterThan(1);
    for (const choice of EXPIRY_CHOICES) {
      expect(Number.isInteger(choice.days)).toBe(true);
      expect(choice.days).toBeGreaterThanOrEqual(1);
      expect(choice.days).toBeLessThanOrEqual(90);
    }
  });

  it("builds the full link from the page's origin and the server's path", () => {
    expect(fullLink("https://studio.example.com", "/studio/v1/shared/abc")).toBe("https://studio.example.com/studio/v1/shared/abc");
    expect(fullLink("https://studio.example.com/", "/studio/v1/shared/abc")).toBe("https://studio.example.com/studio/v1/shared/abc");
    expect(fullLink("http://127.0.0.1:4191", "studio/v1/shared/abc")).toBe("http://127.0.0.1:4191/studio/v1/shared/abc");
  });

  it("knows which origins open on this computer only", () => {
    for (const origin of ["http://127.0.0.1:4191", "http://localhost:3000", "http://[::1]:80", "http://studio.localhost:1"]) expect(isLoopbackOrigin(origin)).toBe(true);
    for (const origin of ["https://studio.example.com", "http://10.0.0.5:8080", "not a url"]) expect(isLoopbackOrigin(origin)).toBe(false);
  });

  it("turns a refusal into words: off is its own state, never route not found", () => {
    expect(shareProblem(new StudioClientError(404, "share_disabled", "Sharing is turned off on this server."))).toEqual({ kind: "off" });
    const gone = shareProblem(new StudioClientError(404, "not_found", "route not found"));
    expect(gone).toMatchObject({ kind: "failed" });
    expect(JSON.stringify(gone)).not.toMatch(/route not found/i);
    expect(shareProblem(new StudioClientError(409, "run_not_terminal", "x"))).toMatchObject({ kind: "failed", words: expect.stringContaining("finished") });
    expect(shareProblem(new StudioClientError(403, "share_not_permitted", "Only the person who started this run or shared it can manage its share link."))).toMatchObject({ words: expect.stringContaining("Only the person") });
    expect(shareProblem(new Error("network"))).toMatchObject({ kind: "failed" });
  });
});
