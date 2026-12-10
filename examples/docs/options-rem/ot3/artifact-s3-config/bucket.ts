// ArtifactS3Config: the artifact store in a MinIO or S3-compatible bucket. Run it with
// bucket-output.ts, which starts a stand-in S3 service on loopback.
import { ArtifactFsError, createS3ArtifactFs } from "@omega/core";

export async function main(endpoint = process.env.S3_ENDPOINT ?? "http://127.0.0.1:9000") {
  const store = createS3ArtifactFs({
    endpoint, // (1)
    bucket: "omega-artifacts", // (2)
    region: "eu-west-1", // (3)
    prefix: "/runs/2026-09/", // (4)
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "", // (5)
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
    sessionToken: process.env.S3_SESSION_TOKEN ?? "", // (6)
    maxContentBytes: 1_024, // (7)
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5_000) }) // (8)
  });
  const code = (error: unknown) => (error as ArtifactFsError).code;
  const lines = [`root: ${store.root}`];
  const note = await store.put("Deploy at 09:00.", { kind: "text" });
  lines.push(`put: ${note.uri}`, `get: ${await store.getText(note)}`);
  const again = await store.put("Deploy at 09:00.", { kind: "text" }); // (9)
  lines.push(`put again: ${again.id === note.id ? "the same ref" : "a new ref"}`);
  await store
    .put("x".repeat(2_048), { kind: "text" })
    .catch((error) => lines.push(`put 2048 bytes: ${code(error)}`));
  lines.push(`list: ${(await store.list()).length} object`);
  for (const line of lines) console.log(line);
  return lines;
}
