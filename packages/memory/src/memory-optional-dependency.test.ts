import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import { FaissMemoryStore } from "./backends/memory-faiss.js";
import { KuzuLocalMemoryStore } from "./backends/memory-kuzu-local.js";
import { LanceDbMemoryStore } from "./backends/memory-lancedb.js";
import {
  MemoryStoreOptionalDependencyError,
  loadMemoryStoreOptionalDependency,
  optionalDependencyInstallCommand,
  optionalDependencyNamespace,
  requireOptionalExport,
  type MemoryStoreOptionalDependency
} from "./memory-optional-dependency.js";

/**
 * THE ABSENT-PACKAGE PATH — the half of the OPTIONAL-DEP class that has to work on a machine that
 * installed nothing, which is every machine by default.
 *
 * The rule this file defends is rule 3 of the class: an absent package throws a NAMED, actionable
 * error and NEVER falls back silently. A silent fallback would be indistinguishable, from the
 * caller's side, from the store working — their records would go somewhere else and the first
 * evidence would be a retrieval regression nobody could attribute.
 *
 * The store cases below deliberately do NOT inject a loader. They exercise the REAL dynamic import
 * that production takes, against this repository's real `node_modules`, which genuinely contains
 * none of the three packages (verified: all three are `MODULE_NOT_FOUND` from `packages/core`). That
 * makes this the production resolution path measured for free — and it is guarded by an INVERSE
 * skip, so if a package ever IS installed here the case says so out loud instead of quietly
 * asserting nothing.
 */

const SPEC: MemoryStoreOptionalDependency = {
  store: "TestStore",
  packageName: "@example/absent-package",
  certifiedVersion: "1.2.3"
};

/** Resolvable from THIS package, i.e. would the real `import(name)` in a driver succeed? */
function resolvable(packageName: string): boolean {
  try {
    createRequire(import.meta.url).resolve(packageName);
    return true;
  } catch {
    return false;
  }
}

describe("MemoryStoreOptionalDependencyError", () => {
  it("names the exact install line, pinned to the certified version", () => {
    const error = new MemoryStoreOptionalDependencyError(SPEC, "absent");
    expect(error.installCommand).toBe("npm install @example/absent-package@1.2.3");
    expect(error.message).toContain("npm install @example/absent-package@1.2.3");
    expect(optionalDependencyInstallCommand(SPEC)).toBe("npm install @example/absent-package@1.2.3");
  });

  it("carries the store, package, version and reason as structured fields, not just prose", () => {
    const error = new MemoryStoreOptionalDependencyError(SPEC, "absent");
    expect(error.name).toBe("MemoryStoreOptionalDependencyError");
    expect(error.store).toBe("TestStore");
    expect(error.packageName).toBe("@example/absent-package");
    expect(error.certifiedVersion).toBe("1.2.3");
    expect(error.reason).toBe("absent");
    expect(error).toBeInstanceOf(Error);
  });

  it("distinguishes an UNLOADABLE package from an absent one, because the remedies differ", () => {
    // A native package present in node_modules with no binary for this platform is not fixed by
    // installing harder, so it must not be described as missing.
    const error = new MemoryStoreOptionalDependencyError(SPEC, "unloadable");
    expect(error.reason).toBe("unloadable");
    expect(error.message).toContain("could not load it");
    expect(error.message).toContain(process.platform);
    expect(error.message).not.toContain("is not installed");
  });
});

describe("loadMemoryStoreOptionalDependency", () => {
  it("classifies a MODULE_NOT_FOUND as absent", async () => {
    const loader = async () => {
      const error = new Error("Cannot find package '@example/absent-package'") as Error & { code?: string };
      error.code = "ERR_MODULE_NOT_FOUND";
      throw error;
    };
    await expect(loadMemoryStoreOptionalDependency(SPEC, loader)).rejects.toMatchObject({
      name: "MemoryStoreOptionalDependencyError",
      reason: "absent"
    });
  });

  it("classifies any OTHER import failure as unloadable, not as absent", async () => {
    const loader = async () => {
      throw new Error("dlopen failed: no suitable image found");
    };
    await expect(loadMemoryStoreOptionalDependency(SPEC, loader)).rejects.toMatchObject({ reason: "unloadable" });
  });

  it("treats a module that resolves to nothing as unloadable rather than returning it", async () => {
    await expect(loadMemoryStoreOptionalDependency(SPEC, async () => undefined)).rejects.toMatchObject({ reason: "unloadable" });
  });

  it("returns the module when the injected loader supplies one", async () => {
    const module = { connect: () => undefined };
    await expect(loadMemoryStoreOptionalDependency(SPEC, async () => module)).resolves.toBe(module);
  });
});

describe("module namespace handling", () => {
  it("finds exports on a CJS default as well as at the top level", () => {
    expect(optionalDependencyNamespace({ default: { Database: 1 } })["Database"]).toBe(1);
    expect(optionalDependencyNamespace({ Database: 2 })["Database"]).toBe(2);
    // A true ESM namespace wins over a stale `default` copy of the same name.
    expect(optionalDependencyNamespace({ default: { Database: 1 }, Database: 3 })["Database"]).toBe(3);
  });

  it("names what was missing AND what was present when an export is absent", () => {
    try {
      requireOptionalExport(SPEC, { Connection: 1, Database: 2 }, "connect");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(MemoryStoreOptionalDependencyError);
      expect((error as Error).message).toContain("exports no connect");
      expect((error as Error).message).toContain("Connection, Database");
    }
  });
});

/**
 * The three real stores, through the REAL import path, with nothing injected. Each case is
 * inverse-skipped: it runs only while the package is genuinely absent here, which is the state this
 * repository is in by construction (nothing lands in `dependencies`).
 */
describe("the drivers refuse to open without their optional package, by name", () => {
  const cases = [
    {
      packageName: "@lancedb/lancedb",
      store: "LanceDbMemoryStore",
      version: "0.37.1",
      open: () => LanceDbMemoryStore.open("/tmp/omega-optdep-absent-lance")
    },
    {
      packageName: "kuzu",
      store: "KuzuLocalMemoryStore",
      version: "0.11.3",
      open: () => KuzuLocalMemoryStore.open("/tmp/omega-optdep-absent-kuzu")
    },
    {
      packageName: "faiss-napi",
      store: "FaissMemoryStore",
      version: "0.10.3",
      open: () => FaissMemoryStore.open("/tmp/omega-optdep-absent-faiss/sidecar.json")
    }
  ] as const;

  for (const subject of cases) {
    const present = resolvable(subject.packageName);
    it.skipIf(present)(`${subject.store} throws a named error naming ${subject.packageName}`, async () => {
      let thrown: unknown;
      try {
        await subject.open();
      } catch (error) {
        thrown = error;
      }
      // Never a silent fallback, never a generic error: the whole class rests on this.
      expect(thrown).toBeInstanceOf(MemoryStoreOptionalDependencyError);
      const error = thrown as MemoryStoreOptionalDependencyError;
      expect(error.reason).toBe("absent");
      expect(error.store).toBe(subject.store);
      expect(error.packageName).toBe(subject.packageName);
      expect(error.installCommand).toBe(`npm install ${subject.packageName}@${subject.version}`);
      expect(error.message).toContain(`npm install ${subject.packageName}@${subject.version}`);
    });
    it.skipIf(!present)(`${subject.packageName} is INSTALLED here — the absent-path case cannot run`, () => {
      // Not a pass dressed as a skip: this states that the repository gained a package it is not
      // supposed to carry, which is itself the finding.
      expect(present).toBe(true);
    });
  }
});
