import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  omegaPluginIntegrity,
  parseOmegaPluginManifest,
  resolveOmegaPluginMcpServers,
} from "@omega/core";

// Use Omega's resolver with an isolated environment. No credentials or network access are needed.
export function preview(env: Record<string, string>) {
  const root = join(import.meta.dirname, "plugin");
  const parsed = parseOmegaPluginManifest(
    JSON.parse(readFileSync(join(root, "omega.plugin.json"), "utf8")),
  );
  if (!parsed.ok) throw new Error(parsed.errors.join(", "));
  const { manifest } = parsed;
  return resolveOmegaPluginMcpServers(
    [
      {
        id: manifest.id,
        version: manifest.version,
        root,
        enabled: true,
        installedAt: "2026-12-30T00:00:00Z",
        source: { kind: "local", path: root },
        manifest,
        integrity: omegaPluginIntegrity(manifest, []),
      },
    ],
    { env, omegaVersion: "1.17.0", joinPath: join },
  );
}

if (process.argv[1] === import.meta.filename) {
  const missing = preview({});
  console.log(`No inbox key supplied. Omega loads ${missing.servers.length} mail servers.`);
  const [server] = preview({ ATOMIC_MAIL_API_KEY: "offline" }).servers;
  if (!server) throw new Error("Could not resolve the inbox plugin");
  console.log(`Offline preview for ${server.url}`);
  console.log(`Enabled tools: ${server.enabledTools?.join(", ")}`);
  console.log("Try asking for the latest email about a delivery date.");
}
