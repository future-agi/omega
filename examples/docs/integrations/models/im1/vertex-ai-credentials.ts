import {
  VERTEX_CREDENTIAL_ENV_KEYS,
  resolveVertexCredentialsPath,
  vertexGeminiProviderId
} from "@omega/core";

export async function main(env: Record<string, string | undefined> = {
  OMEGA_VERTEX_SA: "/path/to/key.json",
  GOOGLE_APPLICATION_CREDENTIALS: "/path/to/other-key.json"
}) {
  return [
    `looked up, in order: ${VERTEX_CREDENTIAL_ENV_KEYS.join(", ")}`, // (1)
    `key file: ${resolveVertexCredentialsPath(env)}`, // (2)
    `global id: ${vertexGeminiProviderId("gemini-3.5-flash", "global")}`, // (3)
    `regional id: ${vertexGeminiProviderId("gemini-3.5-flash", "europe-west4")}` // (4)
  ];
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
