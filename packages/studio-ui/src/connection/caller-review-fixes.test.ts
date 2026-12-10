// The role name never claims less than the lists say, a 403 the list did not foresee is said in the role's voice with the server's reason, and only the
// signed-in caller's own whole id is named in a record. Deterministic unit checks; not browser evidence.
import { StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { roleWords } from "./CallerPopover.js";
import { refusedOnAttempt, SERVER_REFUSED_WORDS } from "./caller-may.js";
import { personWords } from "./caller-words.js";

const user = (may: NonNullable<StudioCaller["may"]>, id = "ada"): StudioCaller => ({ kind: "user", name: "Ada Lovelace", id, may });
const infoOf = (caller: StudioCaller): StudioInfo => ({ caller } as unknown as StudioInfo);
const refused = new StudioClientError(403, "forbidden", "This preset is not covered");

describe("caller words after review", () => {
  it("names a caller that may change a few things but not run a Viewer, the summary and lists naming those, and a read-only one a Viewer", () => {
    expect(roleWords(user(["prices:write"]))).toBe("Viewer");
    expect(roleWords(user(["prices:write", "deployment:stop"]))).toBe("Viewer");
    expect(roleWords(user(["prices:write", "crons:create", "queues:review"]))).toBe("Viewer");
    expect(roleWords(user([]))).toBe("Viewer");
  });

  it("says a 403 the list allowed in the role's voice with the server's reason after it, and a role refusal in the role's words", () => {
    expect(refusedOnAttempt(refused, "run", infoOf(user(["run"])))).toBe("Your role can't run agents or send messages. This preset is not covered.");
    expect(refusedOnAttempt(refused, "run", infoOf(user(["run"])))?.startsWith(SERVER_REFUSED_WORDS)).toBe(false);
    expect(refusedOnAttempt(refused, "run", infoOf(user([])))).toBe("Your role can't run agents or send messages");
  });

  it("names only the signed-in caller's whole, unescaped id in a record", () => {
    expect(personWords("ada", user([]))).toBe("Ada Lovelace (ada)");
    expect(personWords("a\\u202eb", user([], "a\\u202eb"))).toBe("a\\u202eb");
    expect(personWords("bob", user([]))).toBe("bob");
  });
});
