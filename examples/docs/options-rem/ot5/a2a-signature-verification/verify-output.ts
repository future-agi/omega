// Run verify.ts on the FX desk's card, signed by its publisher, and on the same card unsigned.
import { CARD, JWKS, signCard } from "./sign.ts";
import { main as example } from "./verify.ts";

export async function main() {
  return example(signCard(CARD), CARD, JWKS);
}

if (process.argv[1] === import.meta.filename) await main();
