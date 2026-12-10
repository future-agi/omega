// The command behind the "What you see" blocks on the install-and-build page. From the repo root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
//
// The install.sh cases run the real script with a PATH that holds only a stand-in `node` and
// `dirname`. The stand-in runs the real Node guard with a simulated process.versions.node; it does
// not emulate an older runtime. The script stops before it builds or installs anything.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../../../", import.meta.url));
const INSTALL_SH = path.join(REPO, "install.sh");
const ANSI = /\u001b\[[0-9;]*m/g;

export const CASES = ["old-node", "no-pnpm", "missing-export", "unlinked-package", "by-path", "outside-checkout"] as const;

/**
 * A reader's own file, outside the checkout, that imports a package's build by absolute path: the
 * page shows the file and its output, with the checkout's path as `<checkout>/`.
 */
export function importByPath(pkg: "sdk" | "core", name: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-by-path-"));
  try {
    const source =
      `import { ${name} } from "${REPO}packages/${pkg}/dist/index.js";\n` +
      `console.log(\`${name}: \${typeof ${name}}\`);\n`;
    writeFileSync(path.join(dir, "my-agent.mjs"), source);
    const run = spawnSync(process.execPath, ["my-agent.mjs"], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_NO_WARNINGS: "1" },
      timeout: 30_000
    });
    const shown = `$ cat my-agent.mjs\n${source}\n$ node my-agent.mjs\n${run.stdout.trim()}${run.stderr.trim()}`;
    return { status: run.status, text: shown.split(REPO).join("<checkout>/") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run the real installer guard with a simulated Node version and no pnpm on PATH. */
function installWithNode(version: string) {
  const bin = mkdtempSync(path.join(tmpdir(), "omega-install-check-"));
  try {
    const preload = path.join(bin, "node-version.mjs");
    writeFileSync(preload, `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version.replace(/^v/, ""))} });\n`);
    writeFileSync(path.join(bin, "node"), '#!/bin/sh\nexec "$OMEGA_EXAMPLE_NODE" --import "$OMEGA_EXAMPLE_NODE_PRELOAD" "$@"\n');
    chmodSync(path.join(bin, "node"), 0o755);
    symlinkSync("/usr/bin/dirname", path.join(bin, "dirname"));
    const run = spawnSync("/bin/bash", [INSTALL_SH], {
      encoding: "utf8",
      env: {
        PATH: bin,
        HOME: bin,
        OMEGA_EXAMPLE_NODE: process.execPath,
        OMEGA_EXAMPLE_NODE_PRELOAD: preload
      },
      timeout: 30_000
    });
    return { status: run.status, stdout: run.stdout.replace(ANSI, ""), stderr: run.stderr.replace(ANSI, "") };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

/** Run a one-line ES module with this Node.js, from `cwd`, and return its first error line. */
function importIn(cwd: string, source: string, flags: readonly string[] = []) {
  const run = spawnSync(process.execPath, [...flags, "--input-type=module", "-e", source], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_NO_WARNINGS: "1" },
    timeout: 30_000
  });
  const line = run.stderr.split("\n").find((text) => /^(?:\w*Error|Error)[ :[]/.test(text)) ?? run.stderr.trim();
  return { status: run.status, line, stdout: run.stdout.trim() };
}

export async function main(name = "old-node") {
  switch (name) {
    case "old-node": {
      const run = installWithNode("v20.18.0");
      return { status: run.status, text: `$ ./install.sh\n${run.stderr.trim()}` };
    }
    case "no-pnpm": {
      const run = installWithNode("v22.18.0");
      return { status: run.status, text: `$ ./install.sh\n${run.stderr.trim()}` };
    }
    case "missing-export": {
      const run = importIn(REPO, 'import { createOmegaApp } from "@omega/core";');
      return { status: run.status, text: run.line };
    }
    case "unlinked-package": {
      const run = importIn(REPO, 'await import("@omega/agent-server");');
      return { status: run.status, text: run.line.replace(/imported from \S+/, "imported from <your file>") };
    }
    case "by-path":
      return importByPath("sdk", "runAgent");
    case "outside-checkout": {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-outside-"));
      try {
        const run = importIn(dir, 'await import("@omega/core");');
        return { status: run.status, text: run.line.replace(/imported from \S+/, "imported from <your file>") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    default:
      throw new RangeError(`Unknown case ${name}. Cases: ${CASES.join(", ")}.`);
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).text);
