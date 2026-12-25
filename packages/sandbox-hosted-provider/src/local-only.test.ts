import { afterEach, expect, it, vi } from "vitest";
import { createDaytonaBackend } from "./daytona.js";
import { createE2BBackend } from "./e2b.js";
import { createModalBackend } from "./modal.js";
import { createOmegaHostedBackend } from "./omega.js";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["Daytona", (fetch: never) => createDaytonaBackend({ apiKey: "k", fetch })],
  ["E2B", (fetch: never) => createE2BBackend({ apiKey: "k", fetch })],
  [
    "Modal",
    (fetch: never) =>
      createModalBackend({
        tokenId: "i",
        tokenSecret: "s",
        apiUrl: "https://bridge.example",
        apiKey: "k",
        fetch,
      } as never),
  ],
  [
    "Omega",
    (fetch: never) =>
      createOmegaHostedBackend({ apiKey: "k", apiUrl: "https://sandbox.example", fetch } as never),
  ],
])(
  "a hosted %s sandbox is refused in local-only mode before anything is sent",
  async (_name, backend) => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const send = vi.fn();
    await expect((async () => backend(send as never).create())()).rejects.toThrow(
      /OMEGA_LOCAL_ONLY/u,
    );
    expect(send).not.toHaveBeenCalled();
  },
);
