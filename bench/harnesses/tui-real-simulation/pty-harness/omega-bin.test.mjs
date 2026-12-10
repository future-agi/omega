import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { resolveOmegaBin, resolveOmegaLaunch } from "./omega-bin.mjs";

function withBinaries(run) {
  const dir = mkdtempSync(resolve(tmpdir(), "omega-bin-"));
  try {
    const binaries = {
      dist: resolve(dir, "packages", "cli", "dist", "index.js"),
      shim: resolve(dir, "node_modules", ".bin", "omega"),
      explicit: resolve(dir, "explicit-omega"),
      node: resolve(dir, "trusted-node"),
    };
    for (const path of Object.values(binaries)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\nexit 0\n");
    }
    return run(binaries);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("uses the explicit Omega binary before repository discovery", () => {
  withBinaries(({ explicit }) => {
    chmodSync(explicit, 0o755);
    assert.equal(resolveOmegaBin({ OMEGA_BIN: explicit }), explicit);
  });
});

test("prefers the executable local shim over a non-executable repository build", () => {
  withBinaries(({ dist, shim }) => {
    chmodSync(dist, 0o644);
    chmodSync(shim, 0o755);
    assert.equal(resolveOmegaBin({}, { localOmega: shim, repoOmega: dist }), shim);
  });
});

test("fails closed for an explicit non-executable Omega binary", () => {
  withBinaries(({ explicit, shim }) => {
    chmodSync(explicit, 0o644);
    chmodSync(shim, 0o755);
    assert.throws(
      () => resolveOmegaBin({ OMEGA_BIN: explicit }, { localOmega: shim }),
      new Error(`OMEGA_BIN is not executable: ${explicit}`),
    );
  });
});

test("falls back to omega on PATH when no local candidate is executable or a JS entrypoint", () => {
  withBinaries(({ explicit, shim }) => {
    chmodSync(explicit, 0o644);
    chmodSync(shim, 0o644);
    assert.equal(resolveOmegaBin({}, { localOmega: shim, repoOmega: explicit }), "omega");
  });
});

test("an explicit non-executable compiled JS entrypoint launches through the bound Node runtime", () => {
  withBinaries(({ dist, node }) => {
    chmodSync(dist, 0o644);
    assert.equal(resolveOmegaBin({ OMEGA_BIN: dist }), dist);
    assert.deepEqual(resolveOmegaLaunch({ OMEGA_BIN: dist }, { nodePath: node }), {
      executable: node,
      argsPrefix: [dist],
      launcher: dist,
    });
  });
});

test("release mode rejects PATH/local-shim fallback and binds exact launcher and Node hashes", () => {
  withBinaries(({ dist, shim, node }) => {
    const hash = createHash("sha256").update(requireFile(dist)).digest("hex");
    const nodeHash = createHash("sha256").update(requireFile(node)).digest("hex");
    assert.throws(
      () => resolveOmegaBin({ TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1" }, { localOmega: shim }),
      /gate-attested absolute OMEGA_BIN/u,
    );
    assert.throws(
      () => resolveOmegaBin({
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_BIN: dist,
        TUI_SIM_RELEASE_OMEGA_BIN_SHA256: "0".repeat(64),
      }),
      /altered or non-regular OMEGA_BIN launcher/u,
    );
    const launch = resolveOmegaLaunch({
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      OMEGA_BIN: dist,
      TUI_SIM_RELEASE_OMEGA_BIN_SHA256: hash,
      TUI_SIM_RELEASE_NODE_BIN: node,
      TUI_SIM_RELEASE_NODE_BIN_SHA256: nodeHash,
    }, { nodePath: node });
    assert.deepEqual(launch, { executable: node, argsPrefix: [dist], launcher: dist });
    assert.throws(
      () => resolveOmegaLaunch({
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_BIN: dist,
        TUI_SIM_RELEASE_OMEGA_BIN_SHA256: hash,
        TUI_SIM_RELEASE_NODE_BIN: node,
        TUI_SIM_RELEASE_NODE_BIN_SHA256: nodeHash,
      }, { nodePath: "/path/shim/node" }),
      /altered Node executable/u,
    );
  });
});

test("release mode rejects a same-user symlink launcher", () => {
  withBinaries(({ dist, explicit }) => {
    const linked = `${explicit}-link`;
    symlinkSync(dist, linked);
    const hash = createHash("sha256").update(requireFile(dist)).digest("hex");
    assert.throws(
      () => resolveOmegaBin({
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_BIN: linked,
        TUI_SIM_RELEASE_OMEGA_BIN_SHA256: hash,
      }),
      /altered or non-regular OMEGA_BIN launcher/u,
    );
  });
});

function requireFile(path) {
  return new TextEncoder().encode("#!/bin/sh\nexit 0\n");
}
