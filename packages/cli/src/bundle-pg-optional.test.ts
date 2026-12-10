// The released CLI inlines `pg` (the Postgres run store's driver). pg can require two optional modules on its own:
// `pg-native` (only when `pg.native` is read) and `pg-cloudflare` (only on Cloudflare Workers). Left as they are, Node
// would look those names up wherever omega is installed. bundle.mjs turns both into a module that loads nothing and
// throws one named error, as it already does for ws's optional native speed-ups. bundle.mjs builds when imported,
// so its source is read here; the built bundle itself is checked by the release's load-site gate.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, "..", "scripts", "bundle.mjs");

describe("the CLI bundle stubs pg's optional modules", () => {
  it("resolves pg-native and pg-cloudflare to the bundle's absent-module stub", () => {
    const source = readFileSync(BUNDLE, "utf8");
    const filter = /build\.onResolve\(\{ filter: \/(\^\(\?:[^)]*\)\$)\/ \}, \(args\) => \(\{ path: args\.path, namespace: 'omega-absent-native' \}\)\)/u.exec(source);
    expect(filter, "the absent-native resolver").not.toBeNull();
    const pattern = new RegExp(filter![1]!, "u");
    for (const name of ["pg-native", "pg-cloudflare", "bufferutil", "utf-8-validate"]) expect(pattern.test(name), name).toBe(true);
    for (const name of ["pg", "pg-pool", "pg-protocol"]) expect(pattern.test(name), name).toBe(false);
  });

  it("the stub throws one named error and loads nothing", () => {
    const source = readFileSync(BUNDLE, "utf8");
    expect(source).toContain("error.name = 'OmegaUnbundledModuleError';");
  });
});
