// API starters say where Studio started them (in Chat or in Graph), while person chat wording stays concise.
import { describe, expect, it } from "vitest";
import { startedByWords, startedInGraph } from "./StartedBy.js";

describe("startedByWords for API starters with via", () => {
  it("appends in Chat for API starters from chat, edit and retry", () => {
    expect(startedByWords({ kind: "api", name: "deploy-bot", via: "chat" })).toBe("Started by API client deploy-bot in Chat");
    expect(startedByWords({ kind: "api", name: "deploy-bot", via: "edit" })).toBe("Started by API client deploy-bot in Chat");
    expect(startedByWords({ kind: "api", name: "deploy-bot", via: "retry" })).toBe("Started by API client deploy-bot in Chat");
    expect(startedByWords({ kind: "api", via: "chat" })).toBe("Started by API client in Chat");
  });

  it("appends in Graph for API starters from Graph", () => {
    expect(startedByWords({ kind: "api", name: "deploy-bot", via: "graph" })).toBe("Started by API client deploy-bot in Graph");
    expect(startedByWords({ kind: "api", via: "graph" })).toBe("Started by API client in Graph");
  });

  it("omits a location suffix for API starters without via", () => {
    expect(startedByWords({ kind: "api", name: "deploy-bot" })).toBe("Started by API client deploy-bot");
    expect(startedByWords({ kind: "api" })).toBe("Started by API client");
  });

  it("keeps person wording and person-only startedInGraph", () => {
    expect(startedByWords({ kind: "person", via: "chat" })).toBe("Started by you");
    expect(startedByWords({ kind: "person", via: "edit" })).toBe("Started by you");
    expect(startedByWords({ kind: "person", via: "retry" })).toBe("Started by you");
    expect(startedByWords({ kind: "person", via: "graph" })).toBe("Started by you in Graph");
    expect(startedByWords({ kind: "person", name: "Ada", via: "chat" })).toBe("Started by Ada");
    expect(startedInGraph({ kind: "person", via: "graph" })).toBe(true);
    expect(startedInGraph({ kind: "api", name: "deploy-bot", via: "graph" })).toBe(false);
    expect(startedInGraph({ kind: "api", name: "deploy-bot", via: "chat" })).toBe(false);
  });
});
