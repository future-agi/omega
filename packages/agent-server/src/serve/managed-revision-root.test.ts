// Cloud-only: injected uid; preparation must reject root before starting any lifecycle work.
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import { mintRevisionControlCredential, mintServeToken, revisionControlDigest } from "./token.js";

it("managed mode refuses to start as uid 0", async () => {
  const getuid = vi.fn(() => 0);
  const options = {
    projectPath: fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)),
    storePath: fileURLToPath(new URL("../../.omega/managed-root-unused.sqlite", import.meta.url)),
    token: mintServeToken(), port: 0, getuid,
    env: { OMEGA_DEPLOY_NAME: "managed-root-fixture", OMEGA_DEPLOY_REVISION: "1",
      OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(mintRevisionControlCredential()) },
    revisionMode: "candidate" as const, revisionControlPort: 0, revisionAdmissionGeneration: 0
  };
  let managed: ReturnType<typeof prepareManagedRevisionServer> | undefined;
  try {
    expect(() => { managed = prepareManagedRevisionServer(options); })
      .toThrow("Managed revision control requires a non-root serving user");
    expect(getuid).toHaveBeenCalledExactlyOnceWith();
  } finally { await managed?.close(); }
});
