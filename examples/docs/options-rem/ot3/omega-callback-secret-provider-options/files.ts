// OmegaCallbackSecretProviderOptions: a callback provider over a directory of secret files, one
// file per secret, as container platforms mount them. The callback decides each status.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createCallbackOmegaSecretProvider, resolveOmegaSecretReference } from "@omega/core";

export async function main(directory = process.env.SECRETS_DIR ?? "/run/secrets") {
  const mounted = createCallbackOmegaSecretProvider({
    id: "mounted-files", // (1)
    async resolve(reference) {
      if (!/^[A-Za-z0-9_-]+$/.test(reference.name)) {
        return { status: "invalid", summary: `${reference.name} is not a file name.` }; // (2)
      }
      try {
        const value = (await readFile(join(directory, reference.name), "utf8")).trim(); // (3)
        return { value, metadata: { file: reference.name } };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; // (4)
        throw error; // (5)
      }
    }
  });

  const lines = [`provider ${mounted.id}, kind ${mounted.kind}`]; // (6)
  for (const name of ["ORDERS_TOKEN", "BILLING_TOKEN", "../ORDERS_TOKEN", "CERTS"]) {
    const { value, evidence } = await resolveOmegaSecretReference(mounted, { name });
    const got = value === undefined ? "no value" : `${value.length} chars`;
    lines.push(`${name}: ${evidence.status}, ${got}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
