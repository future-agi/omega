// What the conformance kit's options do, on integrations/models/bring-your-own-provider: the kit runs
// the page's in-house adapter under each set of options and prints its verdict and every gate that did
// not pass. The page shows CASES; its output block runs this file against the stand-in service.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  runOmegaModelProviderConformanceKit,
  type OmegaModelProviderConformanceKitOptions
} from "@omega/model-provider-adapter";
import { inHouseModel } from "../../in-house.ts";
import { installStandIn, SERVICE, SERVICE_KEY } from "../../stand-in.ts";

type KitOptions = Omit<OmegaModelProviderConformanceKitOptions, "provider">;

export const cases = (apiKey: string): readonly (readonly [string, KitOptions])[] => [
  ["live", { live: true }],
  ["no options", {}],
  ["requireLive", { requireLive: true }],
  ["requiredModalities: text, image", { live: true, requiredModalities: ["text", "image"] }],
  ["challenge: false", { live: true, challenge: false }],
  ["prompt and expectedText", { live: true, prompt: "Say: pong", expectedText: "pong" }],
  ["timeoutMs: 10, service answers in 50 ms", { live: true, timeoutMs: 10 }],
  ["the key in metadata", { live: true, metadata: { endpoint: `${SERVICE}?key=${apiKey}` } }],
  [
    "the key in metadata, redactionSecrets",
    { live: true, metadata: { endpoint: `${SERVICE}?key=${apiKey}` }, redactionSecrets: [apiKey] }
  ]
];

export async function main() {
  const lines: string[] = [];
  for (const [label, options] of cases(SERVICE_KEY)) {
    const service = installStandIn({ delayMs: label.startsWith("timeoutMs") ? 50 : 0 });
    try {
      const kit = await runOmegaModelProviderConformanceKit({
        provider: inHouseModel(SERVICE, SERVICE_KEY),
        challengeNonce: "docs",
        generatedAt: "2026-09-25T00:00:00.000Z",
        ...options
      });
      const notPassed = kit.report.gates.filter((gate) => gate.status !== "passed");
      const leaked = JSON.stringify(kit).includes(SERVICE_KEY);
      lines.push(`${label}`);
      lines.push(`  ${kit.status}, ready: ${kit.ready}${leaked ? ", key in evidence" : ""}`);
      for (const gate of notPassed) lines.push(`  ${gate.id}: ${gate.status}`);
    } finally {
      service.restore();
    }
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
