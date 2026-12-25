/** Local-only mode for a model provider. */
import { localOnlyBlockReason } from "@omega/memory/local-only";
import { modelServerEndpoints } from "./trace-context/embedding-telemetry-fields.js";
import type { ModelProvider } from "./types.js";

/** Why local-only mode does not ask `provider`, by the address it recorded; undefined for a provider that recorded none. */
export function localOnlyProviderBlockReason(
  provider: ModelProvider,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const endpoint = modelServerEndpoints.get(provider);
  if (endpoint === undefined) return undefined;
  const address = endpoint.address.includes(":") ? `[${endpoint.address}]` : endpoint.address;
  return localOnlyBlockReason(`http://${address}:${endpoint.port}`, undefined, env);
}
