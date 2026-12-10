/**
 * @module unified-factory
 *
 * Unified multi-provider factory `createSandbox({ provider: "omega" | "modal" | "e2b" | "daytona" | "docker", ... })`
 * returning a full {@link ManagedHostedSandbox} with identical DX across every sandbox backend.
 */
import { createManagedHostedSandbox, type ManagedHostedSandbox } from "./client.js";
import { createDaytonaBackend, type DaytonaOptions } from "./daytona.js";
import { createDockerBackend, type DockerBackendOptions } from "./docker-backend.js";
import { createE2BBackend, type E2BOptions } from "./e2b.js";
import { createModalBackend, type ModalOptions } from "./modal.js";
import { createOmegaHostedBackend, type OmegaHostedOptions } from "./omega.js";

export type UnifiedSandboxProviderName = "omega" | "modal" | "e2b" | "daytona" | "docker";

export type UnifiedSandboxOptions =
  | ({ readonly provider?: "omega"; readonly deleteOnClose?: boolean } & OmegaHostedOptions)
  | ({ readonly provider: "modal"; readonly deleteOnClose?: boolean } & ModalOptions)
  | ({ readonly provider: "e2b"; readonly deleteOnClose?: boolean } & E2BOptions)
  | ({ readonly provider: "daytona"; readonly deleteOnClose?: boolean } & DaytonaOptions)
  | ({ readonly provider: "docker"; readonly deleteOnClose?: boolean } & DockerBackendOptions);

/**
 * Provision a sandbox on any supported backend (`omega` default, `modal`, `e2b`, `daytona`, or local `docker`)
 * behind one consistent {@link ManagedHostedSandbox} interface.
 */
export async function createSandbox(options: UnifiedSandboxOptions = {}): Promise<ManagedHostedSandbox> {
  const deleteOnClose = options.deleteOnClose !== false;
  if (options.provider === "modal") {
    return createManagedHostedSandbox(createModalBackend(options), { deleteOnClose });
  }
  if (options.provider === "e2b") {
    return createManagedHostedSandbox(createE2BBackend(options), { deleteOnClose });
  }
  if (options.provider === "daytona") {
    return createManagedHostedSandbox(createDaytonaBackend(options), { deleteOnClose });
  }
  if (options.provider === "docker") {
    return createManagedHostedSandbox(createDockerBackend(options), { deleteOnClose });
  }
  return createManagedHostedSandbox(createOmegaHostedBackend(options), { deleteOnClose });
}
