// The command behind the Vault tab's output block: it starts the stand-in Vault on loopback, runs
// vault.ts against it, and prints the first two requests the stand-in received.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot3/omega-callback-secret-provider-options/vault-output.ts
import { main as example } from "./vault.ts";
import { STAND_IN_VAULT_TOKEN, startStandInVault } from "./vault-stand-in.ts";

export async function main() {
  const vault = await startStandInVault();
  const token = process.env.VAULT_TOKEN;
  process.env.VAULT_TOKEN = STAND_IN_VAULT_TOKEN;
  try {
    const result = await example(vault.url);
    for (const request of vault.received.slice(0, 2)) {
      const sent = request.headers["x-vault-token"] === STAND_IN_VAULT_TOKEN ? "<token>" : "none";
      console.log(`the stand-in received: ${request.method} ${request.url}, x-vault-token ${sent}`);
    }
    return { ...result, received: vault.received };
  } finally {
    if (token === undefined) delete process.env.VAULT_TOKEN;
    else process.env.VAULT_TOKEN = token;
    await vault.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();
