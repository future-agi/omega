import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseServeArgs, serveHelp } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));

describe("omega serve and the Studio page", () => {
  it("omega serve leaves studio to the server by default; --no-studio and --studio set it, last one wins", () => {
    expect(Object.hasOwn(parseServeArgs(["--project", FIXTURE]), "studio")).toBe(false);
    expect(parseServeArgs(["--project", FIXTURE, "--no-studio"]).studio).toBe(false);
    expect(parseServeArgs(["--project", FIXTURE, "--no-studio", "--studio"]).studio).toBe(true);
    expect(parseServeArgs(["--project", FIXTURE, "--studio", "--no-studio"]).studio).toBe(false);
    expect(() => parseServeArgs(["--project", FIXTURE, "--no-studio=x"])).toThrow("takes no value");
  });

  it("omega serve --help says the page is on and names --no-studio", () => {
    const help = serveHelp();
    expect(help).toContain("the Studio page is served on a loopback address, or with an auth handler, unless --no-studio is given.");
    expect(help).toContain("--no-studio");
    expect(help).not.toContain("off by default");
    expect(help).not.toContain("served only with --studio");
  });

  it("omega serve --help says the page stays off on a non-loopback address with no auth handler", () => {
    expect(serveHelp()).toContain("a non-loopback --host with no auth handler");
  });
});
