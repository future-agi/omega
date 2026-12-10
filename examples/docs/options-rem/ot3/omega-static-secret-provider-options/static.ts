// OmegaStaticSecretProviderOptions: a static provider answers from the `values` map you give it, by
// reference name. Use it in tests, or for a secret your code already holds.
import { createStaticOmegaSecretProvider, resolveOmegaSecretReference } from "@omega/core";

export async function main() {
  const values: Record<string, string | undefined> = {
    ORDERS_TOKEN: "tok-test",
    BILLING_TOKEN: ""
  }; // (1)
  const secrets = createStaticOmegaSecretProvider({ id: "fixture", values }); // (2)
  const status = async (name: string) => {
    const { value, evidence } = await resolveOmegaSecretReference(secrets, { name });
    return `${evidence.status}, value ${value === undefined ? "none" : `${value.length} chars`}`;
  };

  const lines = [
    `ORDERS_TOKEN: ${await status("ORDERS_TOKEN")}`,
    `BILLING_TOKEN: ${await status("BILLING_TOKEN")}`, // (3)
    `SHIPPING_TOKEN: ${await status("SHIPPING_TOKEN")}`
  ];
  values.SHIPPING_TOKEN = "tok-rotated"; // (4)
  lines.push(`SHIPPING_TOKEN after it is added: ${await status("SHIPPING_TOKEN")}`);
  lines.push(`default id: ${createStaticOmegaSecretProvider({ values: {} }).id}`); // (5)
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
