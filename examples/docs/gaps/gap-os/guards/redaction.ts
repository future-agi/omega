// Secret redaction for rendering: recognized secret-field names select scalar values for
// placeholders or fingerprints. Secret references stay readable, and containers are walked.
// Unrecognized field names and credential values can remain.
import { redactSecretsForRendering, secretFingerprint } from "@omega/core";

export const CONFIG = {
  provider: "openai",
  apiKey: "docs-example-api-key",
  webhook: { url: "https://hooks.example.com/ci", signingSecret: "docs-example-signing-secret" },
  credentialRefs: ["vault://ci/openai"], // (1)
  securitySchemes: { apiKey: { type: "apiKey", name: "X-Api-Key", in: "header" } }, // (2)
  pushToken: "docs-example-push-token",
  tenantPin: "4411"
};

export async function main() {
  const placeholder = redactSecretsForRendering(CONFIG); // (3)
  const fingerprinted = redactSecretsForRendering(CONFIG, {
    mode: "fingerprint", // (4)
    additionalSensitiveKeys: ["tenantPin"] // (5)
  });
  for (const [field, value] of Object.entries(placeholder)) {
    console.log(`${field}: ${JSON.stringify(value)}`);
  }
  console.log(`fingerprint mode, apiKey: ${fingerprinted.apiKey}`);
  console.log(`fingerprint mode, tenantPin: ${fingerprinted.tenantPin}`);
  const stable = fingerprinted.apiKey.includes(secretFingerprint(CONFIG.apiKey));
  console.log(`same value, same fingerprint: ${stable}`);
  return { placeholder, fingerprinted };
}

if (process.argv[1] === import.meta.filename) await main();
