import { describe, expect, it } from "vitest";
import { parseStudioProjectManifest, STUDIO_PROJECT_MANIFEST_SCHEMA, validateStudioJsonSchema } from "./index.js";

const valid = ["./auth.mjs:auth", "./security/native-auth.mjs:$auth_2", "./auth.py:auth", "./security/py_auth.py:_auth2", "./auth.mjs.py:Auth"];
const invalid = [
  null, [], true, "./auth.mjs:auth", {}, { path: "./auth.mjs:auth", extra: true }, { path: "./auth.py:auth", extra: true },
  ...["auth.mjs:auth", "package:auth", "/auth.mjs:auth", "file:///auth.mjs:auth", "https://example.invalid/auth.mjs:auth",
    "./auth.ts:auth", "./auth.js:auth", "./auth.cjs:auth", "../auth.mjs:auth", "./../auth.mjs:auth",
    "auth.py:auth", "/auth.py:auth", "../auth.py:auth", "./../auth.py:auth", "./a/../auth.py:auth", "./auth.pyc:auth", "./auth.pyw:auth",
    "./auth.py", "./auth.py:", "./auth.py:$auth", "./auth.py:au$th", "./auth.py:1auth", "./auth.py:auth.more", "./auth.py:auth:other",
    "./auth.py:auth\n", "./auth.py:auth-x", "./auth.py:ação",
    "./a/../auth.mjs:auth", "./a/./auth.mjs:auth", "./a//auth.mjs:auth", "./auth.mjs", "./auth.mjs:",
    "./auth.mjs:1auth", "./auth.mjs:auth.more", "./auth.mjs:auth:other", "./auth.mjs?query:auth", "./auth.mjs#fragment:auth",
    "./auth\\other.mjs:auth", "./auth\u0000.mjs:auth", "./auth.mjs:auth\n", "./auth.mjs:auth\u007f", "./%2e%2e/auth.mjs:auth"
  ].map(path => ({ path }))
];

describe("native project auth manifest", () => {
  it("preserves absent auth and existing manifest behavior", () => {
    expect(parseStudioProjectManifest({ entries: [] })).toEqual({ entries: [] });
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [] })).toEqual([]);
  });
  it.each(valid)("accepts and returns native descriptor %s without evaluating a module", path => {
    // Neither file exists: the pure parser must not resolve, read or import it.
    expect(parseStudioProjectManifest({ entries: [], auth: { path } })).toMatchObject({ auth: { path } });
  });
  it.each(valid)("published schema accepts native descriptor %s", path => {
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], auth: { path } })).toEqual([]);
  });
  it.each(invalid.map((auth, index) => ({ auth, index })))("parser and schema reject malformed declaration $index", ({ auth }) => {
    expect(() => parseStudioProjectManifest({ entries: [], auth })).toThrow();
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], auth }).length).toBeGreaterThan(0);
  });
  it("parser and schema accept storeScope principal and reject any other value or key", () => {
    const scoped = { path: "./auth.py:auth", storeScope: "principal" };
    expect(parseStudioProjectManifest({ entries: [], auth: scoped })).toMatchObject({ auth: scoped });
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], auth: scoped })).toEqual([]);
    for (const extra of [{ storeScope: "user" }, { storeScope: true }, { storeScope: "principal", extra: 1 }]) {
      const auth = { path: "./auth.py:auth", ...extra };
      expect(() => parseStudioProjectManifest({ entries: [], auth })).toThrow();
      expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], auth }).length).toBeGreaterThan(0);
    }
  });
});
