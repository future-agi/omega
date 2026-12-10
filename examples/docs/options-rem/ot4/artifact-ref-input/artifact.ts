// ArtifactRefInput: createArtifactRef(input) builds a reference to stored content. An artifact
// store finds and checks the content by `sha256`; the other fields describe it.
import { createHash } from "node:crypto";
import { createArtifactFs, createArtifactRef } from "@omega/core";

export async function main(root: string) {
  const store = createArtifactFs({ root });
  const policy = new TextEncoder().encode("Refunds take 5 business days.");
  await store.put(policy, { kind: "text" });
  const sha256 = createHash("sha256").update(policy).digest("hex");

  const cited = createArtifactRef({
    id: " refund-policy.md ", // (1)
    kind: "file", // (2)
    sha256, // (3)
    uri: "s3://docs/refund-policy.md", // (4)
    contentType: "text/markdown",
    sizeBytes: policy.byteLength,
    createdAt: "2026-09-25T09:00:00.000Z",
    metadata: { owner: "billing" }
  });
  const stale = createArtifactRef({ id: "refund-policy.md", kind: "file", sha256: "0".repeat(64) });
  const unhashed = createArtifactRef({ id: "refund-policy.md", kind: "file" }); // (5)

  return {
    cited,
    text: await store.getText(cited),
    verified: await store.verify(cited),
    stale: await store.verify(stale),
    unhashed: await store.verify(unhashed).catch((error: Error) => error.message)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main(".omega/artifacts"));
