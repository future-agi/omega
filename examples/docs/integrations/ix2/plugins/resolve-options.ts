// OmegaPluginResolveOptions: which installed plugins may start, and how their servers are named and
// laid out. The plugin record is built in memory here; `omega plugins add` writes the same record.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  omegaPluginIntegrity,
  parseOmegaPluginManifest,
  resolveOmegaPluginMcpServers,
  type InstalledOmegaPlugin,
  type OmegaPluginIntegrityCheck,
  type OmegaPluginResolveOptions
} from "@omega/core";
import { MANIFEST } from "./install-a-plugin.ts";

export async function main() {
  const parsed = parseOmegaPluginManifest(JSON.parse(await readFile(MANIFEST, "utf8")));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const plugin: InstalledOmegaPlugin = {
    id: parsed.manifest.id,
    version: parsed.manifest.version,
    root: "/opt/plugins/notes",
    enabled: true,
    installedAt: "2026-09-25T09:00:00.000Z",
    source: { kind: "local", path: "/opt/plugins/notes" },
    manifest: parsed.manifest,
    integrity: omegaPluginIntegrity(parsed.manifest, [])
  };
  const base: OmegaPluginResolveOptions = {
    env: { NOTES_FILE: "/var/notes.json" }, // (1)
    omegaVersion: "0.0.1", // (2)
    joinPath: (root, relative) => join(root, relative) // (3)
  };
  const drifted: OmegaPluginIntegrityCheck = { status: "drifted", recorded: "a1", actual: "b2" };
  const cases: Record<string, OmegaPluginResolveOptions> = {
    "configured": base,
    "no NOTES_FILE": { ...base, env: {} },
    "older omega": { ...base, omegaVersion: "0.0.0" },
    "name taken": { ...base, reservedServerNames: ["acme.notes.notes"] }, // (4)
    "files changed": { ...base, integrityOf: () => drifted } // (5)
  };
  for (const [label, options] of Object.entries(cases)) {
    const { servers, skipped } = resolveOmegaPluginMcpServers([plugin], options);
    const started = servers.map((server) => `${server.name} ${server.args?.join(" ")}`);
    const reason = skipped[0]?.reason;
    const why = reason?.kind === "unavailable" ? reason.availability.status : reason?.kind;
    console.log(`${label.padEnd(14)} ${started.join("") || `not started: ${why}`}`);
  }
  return { plugin };
}

if (process.argv[1] === import.meta.filename) await main();
