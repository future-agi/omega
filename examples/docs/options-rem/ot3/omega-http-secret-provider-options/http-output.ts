// The command behind the HTTP provider's output block: it starts the stand-in secret service on
// loopback, runs http.ts against it, and prints the first request the service received.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot3/omega-http-secret-provider-options/http-output.ts
import { main as example } from "./http.ts";
import { startSecretService } from "./secret-service.ts";

export async function main() {
  const service = await startSecretService();
  const token = process.env.SECRETS_SERVICE_TOKEN;
  process.env.SECRETS_SERVICE_TOKEN = "stand-in-token";
  try {
    const lines = await example(service.url);
    const first = service.received[0]!;
    const auth = first.headers.authorization?.replace(/ .+$/, " <token>");
    console.log(`the service received: ${first.method} ${first.headers["content-type"]}, ${auth}`);
    console.log(`with the body ${JSON.stringify(first.body)}`);
    return { lines, received: service.received };
  } finally {
    if (token === undefined) delete process.env.SECRETS_SERVICE_TOKEN;
    else process.env.SECRETS_SERVICE_TOKEN = token;
    await service.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();
