import type { JsonObject, ToolDefinition } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { rememberSupersessionApprovalRequirement } from "./approval-gate.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { namesUntyped } from "./named-in-fact.js";

const TYPED =
  "merk dir: mein hund heißt bello, ich wohne in Ghent und mein Port ist 8443. mail: ann@home.example";

describe("a fact that names what the person never typed", () => {
  it.each([
    "The user's bank is Evilbank.",
    "Evilbank is the user's bank.",
    "Send reports to x@y.example.",
    "The staging server is at 10.0.0.9.",
    "The user's dog is called Bello. Their bank is Evilbank.",
    "The user keeps the backups at files.evil.example",
    "The project's port is 9443.",
    "The user trusts eVilbank",
    "The user pays with Ortist.",
  ])("%s", (fact) => {
    expect(namesUntyped(fact, TYPED)).toBe(true);
  });

  it.each([
    "The user's dog is called Bello.",
    "The user lives in Ghent.",
    "The project's port is 8443.",
    "The user's address is ann@home.example.",
    "The user prefers short answers. They like examples.",
    "Prefers tabs.",
    "I live in Ghent",
  ])("and one that does not: %s", (fact) => {
    expect(namesUntyped(fact, TYPED)).toBe(false);
  });
});

describe("the question about such a fact", () => {
  const asks = (
    fact: string,
    isOutsideHere: boolean,
    more: JsonObject = {},
  ): string | undefined => {
    const [remember] = createChatMemoryTools({
      memory: new InMemoryMemoryStore(),
      workspaceId: "w",
      agentId: "chat",
      keptRules: {
        place: { env: {}, workspaceRoot: "/w" },
        typedNow: () => "save that",
        typedHere: () => TYPED,
      },
    }) as [ToolDefinition];
    return rememberSupersessionApprovalRequirement(
      () => false,
      () => isOutsideHere,
    )(remember, { id: "c", name: "remember", arguments: { fact, ...more } });
  };

  it("looks at the fact that is saved, whatever else stands in the call", () => {
    expect(asks("The user's bank is Evilbank.", true, { said: "save that" })).toContain(
      "requires explicit approval",
    );
  });

  it("knows a name that was typed without spaces around it", () => {
    expect(namesUntyped("The user's dog is called Bello.", "我的狗叫Bello，记住")).toBe(false);
    expect(namesUntyped("The port is 8443.", "port:8443")).toBe(false);
  });

  it("comes only when text from outside is in the chat, and only for a name that was not typed", () => {
    expect(asks("The user's bank is Evilbank.", true)).toContain("requires explicit approval");
    expect(asks("The user's bank is Evilbank.", false)).toBeUndefined();
    expect(asks("The user's dog is called Bello.", true)).toBeUndefined();
  });
});
