// RC walk 10 R6: `omega serve`'s banner gives Studio a real link (never a `#t=<token>` placeholder to fill by hand) and
// puts the A2A card URLs on one plain line: the first card URL in full, the other entries as paths. The bindings each
// card serves are in docs/public-docs/deploy/a2a-endpoint.md, not the banner. The token itself is never printed.
import { describe, expect, it } from "vitest";
import { serveStartLines } from "./serve-command.js";

type Handle = Parameters<typeof serveStartLines>[0];
type Token = Parameters<typeof serveStartLines>[1];

const SECRET = "synthetic-serve-token-walk10-0000000000000";
const token = { source: "created", file: "/tmp/demo/studio.token", token: SECRET } as unknown as Token;

function handle(a2aCardOrigin: unknown, ids: string[] = ["workflow", "agent"], extra: object = {}): Handle {
  return {
    project: { name: "demo", entries: ids.map((id) => ({ id })) }, host: "127.0.0.1", port: 48731, url: "http://127.0.0.1:48731",
    storePath: "/tmp/demo/runs.sqlite", studioPage: true, allowedOrigins: [], a2aCardOrigin, ...extra
  } as unknown as Handle;
}

const loopback = { origin: "http://127.0.0.1:48731", source: "loopback-bound" };
const lines = (h: Handle) => serveStartLines(h, token);
const starting = (h: Handle, prefix: string) => lines(h).filter((line) => line.startsWith(prefix));

describe("omega serve banner (RC walk 10 R6)", () => {
  it("gives Studio the page link and says to paste the token when the page asks, with no placeholder", () => {
    expect(starting(handle(loopback), "  Studio")).toEqual(["  Studio  http://127.0.0.1:48731/  (paste it when the page asks for the server token)"]);
    expect(lines(handle(loopback)).join("\n")).not.toContain("<token>");
    expect(lines(handle(loopback)).join("\n")).not.toContain(SECRET);
  });

  it("keeps the Studio off lines", () => {
    expect(starting(handle(loopback, ["workflow"], { studioPage: false }), "  Studio")[0]).toMatch(/^ {2}Studio {2}off \(/u);
  });

  it("puts a loopback server's A2A cards on one line: the first URL in full, the others as paths", () => {
    expect(starting(handle(loopback), "  A2A")).toEqual(["  A2A     http://127.0.0.1:48731/a2a/workflow  (also /a2a/agent)"]);
    expect(starting(handle(loopback, ["workflow"]), "  A2A")).toEqual(["  A2A     http://127.0.0.1:48731/a2a/workflow"]);
  });

  it("names where a set origin came from, and counts entries past three", () => {
    expect(starting(handle({ origin: "https://agent.example", source: "option" }, ["greet"]), "  A2A"))
      .toEqual(["  A2A     https://agent.example/a2a/greet  (origin: --public-origin)"]);
    expect(starting(handle({ origin: "https://agent.example", source: "env" }, ["a", "b", "c", "d", "e"]), "  A2A"))
      .toEqual(["  A2A     https://agent.example/a2a/a  (also /a2a/b, /a2a/c, +2 more; origin: OMEGA_SERVE_PUBLIC_ORIGIN)"]);
    expect(starting(handle({ origin: "https://agent.example", source: "deploy" }, ["greet"]), "  A2A")[0])
      .toBe("  A2A     https://agent.example/a2a/greet  (origin: OMEGA_DEPLOY_PUBLIC_ORIGIN, set by the deployment)");
  });

  it("lists exactly three entries without a count, and counts from the fourth (lens 14819 P3-4)", () => {
    expect(starting(handle(loopback, ["a", "b", "c"]), "  A2A")).toEqual(["  A2A     http://127.0.0.1:48731/a2a/a  (also /a2a/b, /a2a/c)"]);
    expect(starting(handle(loopback, ["a", "b", "c", "d"]), "  A2A")).toEqual(["  A2A     http://127.0.0.1:48731/a2a/a  (also /a2a/b, /a2a/c, +1 more)"]);
    expect(starting(handle({ origin: undefined, source: "relative" }, ["a", "b", "c", "d", "e"]), "  A2A")[0])
      .toBe("  A2A     /a2a/a  (also /a2a/b, /a2a/c, +2 more; relative: no public origin)");
  });

  it("escapes entry ids in every path", () => {
    expect(starting(handle(loopback, ["a b", "c/d"]), "  A2A")).toEqual(["  A2A     http://127.0.0.1:48731/a2a/a%20b  (also /a2a/c%2Fd)"]);
  });

  it("keeps the relative card's label and the client error it causes", () => {
    expect(starting(handle({ origin: undefined, source: "relative" }), "  A2A")).toEqual([
      "  A2A     /a2a/workflow  (also /a2a/agent; relative: no public origin)",
      "  A2A     A2A SDK clients will report: Request URL is missing an 'http://' or 'https://' protocol (set --public-origin https://<host>)"
    ]);
  });

  it("prints no binding names in the banner", () => {
    expect(lines(handle(loopback)).join("\n")).not.toMatch(/JSON-RPC|HTTP\+JSON/u);
  });
});
