import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gatewayHomeDir, loadGatewayConfig } from "@omega/gateway";
import { main } from "./config-files.ts";

test("each save merges into the platform's entry; remove drops it; the file is private", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-gateway-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { dir, config, removed } = await main(home);
  assert.equal(dir, home);
  assert.equal(removed, true);
  assert.deepEqual(config, {
    platforms: { whatsapp: { botToken: "EAAG-demo", webhookSecret: "app-secret", verifyToken: "verify-me", phoneNumberId: "1098765" } }
  });
  const file = join(home, "gateway.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), config);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("with OMEGA_HOME unset the home is ~/.omega; a missing file reads as no platforms", () => {
  assert.equal(gatewayHomeDir({ HOME: "/home/ana" }).endsWith(".omega"), true);
  assert.deepEqual(loadGatewayConfig({ OMEGA_HOME: join(tmpdir(), "omega-gateway-missing-dir") }), { platforms: {} });
});
