import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { StudioClientError, StudioStreamRefused } from "@omega/studio-protocol/client";
import { gateForFailure, serverOfRefusal } from "./gate.js";

// omega serve answers a request it does not accept in two ways: no token at all (unauthorized), or a token it does not
// take (invalid_token, which is also what the page's first question gets). Both name the agent server, so the gate asks for
// the server token behind omega serve either way, not for omega dev's key.
const MISSING = "This request carries no valid bearer token for this agent server.";
const REFUSED = "This request's bearer token is not accepted by this agent server. Pass the bearer token itself, not its sha256 digest: the contents of the token file that omega serve token wrote or omega deploy printed.";

describe("the gate names omega serve from its refusal", () => {
  it("reads the missing-token answer as omega serve", () => {
    expect(serverOfRefusal(MISSING)).toBe("serve");
  });
  it("reads the not-accepted-token answer as omega serve", () => {
    expect(serverOfRefusal(REFUSED)).toBe("serve");
  });
  it("asks for the server token on the first question when omega serve refuses its token", () => {
    expect(gateForFailure(new StudioClientError(401, "invalid_token", REFUSED), false, true)).toEqual({ kind: "no-token", via: "serve" });
    expect(gateForFailure(new StudioClientError(401, "invalid_token", REFUSED), true, true)).toEqual({ kind: "rejected", via: "serve" });
  });
});

// omega dev's own words, read from the file that says them: when they change and the page no longer knows them, a tab gets
// the card for a server that does not name itself.
describe("the gate names omega dev from its refusal", () => {
  it("reads the words omega dev refuses a request with today, and the ones it used before", () => {
    const source = readFileSync(new URL("../../../studio/src/auth/request-gate.ts", import.meta.url), "utf8");
    const words = /return "(This request carries [^"]+)"/.exec(source)?.[1];
    expect(serverOfRefusal(words ?? "")).toBe("dev");
    expect(serverOfRefusal("This request carries no valid Studio token. Open Studio from the link omega dev printed.")).toBe("dev");
    expect(serverOfRefusal("Unauthorized.")).toBeUndefined();
  });
});

// A server that says what it expects (`error.details.expects`) is believed over its words, which may change; one that does
// not, or that says something this page does not know, is known by its words.
describe("the gate asks for what the server says it expects", () => {
  // Read from the file that says them, as omega dev's above.
  const SIGN_IN = /PROJECT_IDENTITY_FIX = "([^"]+)"/.exec(readFileSync(new URL("../../../agent-server/src/serve/auth/credential-refusal.ts", import.meta.url), "utf8"))?.[1] ?? "";
  const refused = (message: string, expects?: string) => new StudioClientError(401, "unauthorized", message, expects === undefined ? undefined : { expects });
  it.each([
    ["the project's sign-in", "Any words.", "project_identity", { served: true }],
    ["the project's sign-in, by the words of omega serve", SIGN_IN, undefined, { served: true }],
    ["the project's sign-in, by its earlier words", "This request carries no valid identity for this agent server.", undefined, { served: true }],
    ["the server's token", SIGN_IN, "serve_token", { via: "serve" }],
    ["omega dev's key", "Any words.", "studio_key", { via: "dev" }],
    ["the server's token, said with a word this page does not know", MISSING, "something_new", { via: "serve" }],
    ["nothing it names", "Any words.", undefined, {}]
  ] as const)("%s", (_name, message, expects, gate) => {
    expect(gateForFailure(refused(message, expects), true)).toEqual({ kind: "rejected", ...gate });
    expect(gateForFailure(refused(message, expects), false)).toEqual({ kind: "no-token", ...gate });
    // A refused stream has the whole answer as text.
    const body = JSON.stringify({ error: { code: "unauthorized", message, ...(expects === undefined ? {} : { details: { expects } }) } });
    expect(gateForFailure(new StudioStreamRefused(401, body), true)).toEqual({ kind: "rejected", ...gate });
    expect(gateForFailure(new StudioStreamRefused(401, "<html>"), true)).toEqual({ kind: "rejected" });
  });
});
