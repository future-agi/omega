// Every place that starts a bridge child takes the host configuration as a named, required option, so a caller cannot start a child
// without deciding what the host configuration is. The serve ASGI mount reads one frozen object for all its starts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), "utf8");

describe("START-SITES-NEED-HOST-CONFIG", () => {
  it.each([["process.ts", "BridgeProcessOptions"], ["kind.ts", "startBridge"], ["asgi.ts", "startAsgiApplication"]])(
    "%s declares hostConfiguration as a required option of %s", (file) => {
      const source = read(`./${file}`);
      const declarations = source.match(/^\s*(?:readonly )?hostConfiguration\??:/gm) ?? [];
      expect(declarations.length).toBeGreaterThan(0);
      for (const declaration of declarations) expect(declaration, `${file}: ${declaration.trim()}`).not.toContain("?");
    }
  );
  it("the ASGI start forwards the host configuration it was given without a conditional spread", () => {
    expect(read("./asgi.ts")).not.toMatch(/hostConfiguration === undefined \? \{\} : \{ hostConfiguration \}/);
  });
  it("the serve ASGI mount passes one frozen configuration to every start and does not rebuild it from the live environment per start", () => {
    const source = readFileSync(new URL("../../agent-server/src/serve/mounts/custom.ts", import.meta.url), "utf8");
    const start = source.indexOf("startAsgiApplication({");
    expect(start).toBeGreaterThan(0);
    const call = source.slice(start, start + 400);
    expect(call).not.toContain("bridgeHostConfiguration(");
    expect(call).toContain("hostConfiguration,");
    expect(source).toMatch(/options\.hostConfiguration \?\? Object\.freeze\(bridgeHostConfiguration\(/);
  });
});
