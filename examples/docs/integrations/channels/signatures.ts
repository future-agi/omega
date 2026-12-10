// The signature helpers: what a caller sends, and what the registry's default check accepts.
import {
  hmacSha256Hex,
  signHmacHeader,
  verifyHmacSignature,
  verifySecretToken
} from "@omega/gateway";

export async function main() {
  const secret = "replace-with-a-long-random-secret";
  const body = '{"chatId":"cust-1","text":"hi"}';
  const header = signHmacHeader(secret, body); // (1)
  const checks = {
    prefixed: verifyHmacSignature(secret, body, header),
    bareHex: verifyHmacSignature(secret, body, hmacSha256Hex(secret, body)), // (2)
    otherBody: verifyHmacSignature(secret, `${body} `, header), // (3)
    emptySecret: verifyHmacSignature("", body, signHmacHeader("", body)), // (4)
    missingHeader: verifyHmacSignature(secret, body, undefined),
    token: verifySecretToken("s3cret-token", "s3cret-token"), // (5)
    wrongToken: verifySecretToken("s3cret-token", "s3cret-tokem")
  };
  console.log(`header: ${header}`);
  for (const [name, ok] of Object.entries(checks)) console.log(`${name}: ${ok}`);
  return { header, checks };
}

if (process.argv[1] === import.meta.filename) await main();
