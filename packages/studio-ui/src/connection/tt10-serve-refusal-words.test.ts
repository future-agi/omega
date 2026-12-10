import { describe, expect, it } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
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
