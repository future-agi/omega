import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const demand = (condition) => { if (!condition) throw new Error("SDK client build requires canonical files and package-owned staging."); };
function regular(file) {
  demand(lstatSync(file).isFile() && realpathSync(file) === file);
  return readFileSync(file);
}

// Relative module specifiers: static import and export-from, side-effect imports, and import() calls or types.
function relativeSpecifiers(text) {
  const found = [];
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])(\.{1,2}\/[^"'\n]*)\1/g)) found.push(match[2]);
  return found;
}

try {
  demand(args.length === 2 && args[0] === "--outDir" && path.isAbsolute(args[1]));
  const out = args[1];
  demand(path.dirname(out) === root && /^\.dist-staging-.+$/.test(path.basename(out))
    && lstatSync(out).isDirectory() && !lstatSync(out).isSymbolicLink() && realpathSync(out) === out);
  const compiled = spawnSync("tsc", ["-p", "tsconfig.json", "--outDir", out], {
    cwd: root, stdio: "inherit", shell: process.platform === "win32"
  });
  if (compiled.error || compiled.status !== 0) process.exit(compiled.status || 1);

  // The canonical implementation is a build input, never an installed SDK dependency.
  const source = path.resolve(root, "../agent-server/dist/deploy");
  const names = new Set(["client.js", "control-plane.js", "protocol.js", "region.js", "client.d.ts", "control-plane.d.ts", "protocol.d.ts", "region.d.ts", "bundle.d.ts"]);
  const leaves = new Map();
  // Copy the import closure: every relative module a copied file names, code and declaration alike.
  for (const name of names) {
    const bytes = regular(path.join(source, name));
    leaves.set(name, bytes);
    for (const specifier of relativeSpecifiers(bytes.toString("utf8"))) {
      const match = /^\.\/([\w-]+(?:\.[\w-]+)*)\.js$/.exec(specifier);
      demand(match !== null);
      if (name.endsWith(".js")) names.add(`${match[1]}.js`);
      names.add(`${match[1]}.d.ts`);
    }
  }
  const facades = ["deployments.js", "deployments.d.ts"].map((name) => {
    const file = path.join(out, name);
    const text = regular(file).toString("utf8");
    const rewritten = text.replace(/(["'])@omega\/agent-server\/deploy-client\1/g, "$1./deploy-client/client.js$1");
    demand(rewritten !== text);
    return [file, rewritten];
  });
  const destination = path.join(out, "deploy-client");
  mkdirSync(destination);
  for (const [name, bytes] of leaves) writeFileSync(path.join(destination, name), bytes, { flag: "wx" });
  for (const [file, text] of facades) writeFileSync(file, text);
} catch {
  process.stderr.write("SDK client staging failed; the published dist was not changed.\n");
  process.exitCode = 1;
}
