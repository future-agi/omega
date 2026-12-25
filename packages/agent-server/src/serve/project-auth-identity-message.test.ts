// The 401 a server with project authentication answers when no user identity was admitted: it names the header that
// carries the user credential, says to keep the bearer, and says what to check when a credential was sent. It is the same
// text whether or not a credential was presented, and it echoes no value.
import { describe, expect, it } from "vitest";
import { serveRefusal401 } from "./auth/credential-refusal.js";

const FIX = "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.";

describe("the project-auth no-identity 401", () => {
  it("names the project credential header and what to check, for a request with or without a credential", () => {
    expect(serveRefusal401(true, true)).toEqual({ code: "unauthorized", message: FIX, challenge: expect.any(String), details: { expects: "project_identity" } });
    expect(serveRefusal401(false, true).message).toBe(FIX);
  });

  it("leaves the bearer-only answers as they were", () => {
    expect(serveRefusal401(false, false).message).toBe("This request carries no valid bearer token for this agent server.");
    expect(serveRefusal401(true, false).code).toBe("invalid_token");
  });
});
