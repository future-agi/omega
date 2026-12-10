// The Projects page and a project's page are hash routes: a link opens the same page, and back and forward move between them.
import { describe, expect, it } from "vitest";
import { parseRoute, routeHash, sameRoute } from "./routes.js";
import { screenOf } from "./useScreen.js";

const none = { removed: new Set<string>(), kept: new Map<string, readonly string[]>(), leaving: new Set<string>() };

describe("project routes", () => {
  it("#/projects is the Projects page", () => {
    expect(parseRoute("#/projects")).toEqual({ kind: "projects" });
    expect(parseRoute("#/projects/")).toEqual({ kind: "projects" });
    expect(routeHash({ kind: "projects" })).toBe("#/projects");
  });
  it("#/projects/<id> is one project's page, the id decoded", () => {
    expect(parseRoute("#/projects/proj_1")).toEqual({ kind: "project", projectId: "proj_1" });
    expect(parseRoute("#/projects/a%20b")).toEqual({ kind: "project", projectId: "a b" });
    expect(routeHash({ kind: "project", projectId: "a b" })).toBe("#/projects/a%20b");
  });
  it("a hash that does not decode is Home, as every other bad hash is", () => {
    expect(parseRoute("#/projects/%E0%A4%A")).toEqual({ kind: "home" });
    expect(parseRoute("#/projects/a/b")).toEqual({ kind: "home" });
  });
  it("round-trips and compares", () => {
    for (const route of [{ kind: "projects" }, { kind: "project", projectId: "proj_1" }] as const) expect(parseRoute(routeHash(route))).toEqual(route);
    expect(sameRoute({ kind: "projects" }, { kind: "project", projectId: "x" })).toBe(false);
  });
  it("each opens its own screen", () => {
    expect(screenOf({ kind: "projects" }, undefined, none)).toEqual({ kind: "projects" });
    expect(screenOf({ kind: "project", projectId: "proj_1" }, undefined, none)).toEqual({ kind: "project", projectId: "proj_1" });
  });
});
