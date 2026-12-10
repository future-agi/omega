// What omega.plugin.json accepts: parseOmegaPluginManifest is the check `omega plugins add` runs,
// and a manifest with any error installs nothing.
import { parseOmegaPluginManifest, satisfiesOmegaEngine } from "@omega/core";

const base = {
  manifest: "omega-plugin/v1",
  id: "acme.notes",
  name: "Notes",
  version: "1.2.0",
  description: "Saves and lists short notes."
};
const server = { name: "notes", command: "node", args: ["${pluginRoot}/notes-server.mjs"] };

export function main() {
  const cases: Record<string, unknown> = {
    "valid": { ...base, contributes: { mcpServers: [server] } },
    "un-namespaced id": { ...base, id: "notes", contributes: { mcpServers: [server] } },
    "absolute command": {
      ...base,
      contributes: { mcpServers: [{ ...server, command: "/usr/local/bin/notes-server" }] } // (1)
    },
    "plain http": {
      ...base,
      contributes: { mcpServers: [{ name: "notes", url: "http://notes.example.com/mcp" }] } // (2)
    },
    "undeclared config": {
      ...base,
      contributes: { mcpServers: [{ ...server, env: { TOKEN: "${config:NOTES_TOKEN}" } }] } // (3)
    },
    "engine range": { ...base, engines: { omega: "~1.2" }, contributes: { mcpServers: [server] } },
    "no server": { ...base, contributes: { commands: ["notes"] } } // (4)
  };
  for (const [label, manifest] of Object.entries(cases)) {
    const parsed = parseOmegaPluginManifest(manifest);
    console.log(`${label.padEnd(18)} ${parsed.ok ? "ok" : parsed.errors.join("; ")}`);
  }
  for (const range of ["*", ">=0.0.1", "^1.0.0"]) {
    console.log(`engines.omega ${range} on 0.0.1: ${satisfiesOmegaEngine(range, "0.0.1")}`); // (5)
  }
}

if (process.argv[1] === import.meta.filename) main();
