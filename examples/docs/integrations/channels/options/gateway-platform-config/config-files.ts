// GatewayPlatformConfig: what `omega gateway connect` stores per platform in gateway.json.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gatewayHomeDir,
  loadGatewayConfig,
  removeGatewayPlatform,
  saveGatewayPlatform
} from "@omega/gateway";

export async function main(home = mkdtempSync(join(tmpdir(), "omega-gateway-"))) {
  const env = { OMEGA_HOME: home }; // (1)
  saveGatewayPlatform("whatsapp", { botToken: "EAAG-demo", webhookSecret: "app-secret" }, env);
  const whatsappIds = { verifyToken: "verify-me", phoneNumberId: "1098765" };
  saveGatewayPlatform("whatsapp", whatsappIds, env); // (2)
  saveGatewayPlatform("telegram", { botToken: "123456:demo" }, env);
  const removed = removeGatewayPlatform("telegram", env); // (3)
  return { dir: gatewayHomeDir(env), config: loadGatewayConfig(env), removed };
}

if (process.argv[1] === import.meta.filename) await main();
