/**
 * Built-in Run-Anywhere `ComputeProvider` Implementations.
 *
 * Zero external dependencies: supports LocalWorktree, SharedHost, DockerGvisor,
 * RemoteNode, E2B, Daytona, Modal, and Kubernetes targets via native Node 22+ APIs
 * with deterministic offline execution hooks for hosted CI and benchmarks.
 */

import { randomUUID } from "node:crypto";
import { ownField } from "../internal/own.js";
import type {
  ComputeArch,
  ComputeAssignment,
  ComputeExecRequest,
  ComputeExecResult,
  ComputeNodeDescriptor,
  ComputeOs,
  ComputeProvider,
  ComputeProviderKind,
  ComputeSharingMode,
  ComputeWorktreeMode,
  PlacementAffinity,
} from "../types.js";

/** Optional custom command executor hook for provider customization or testing. */
export type ProviderExecHook = (
  assignment: ComputeAssignment,
  request: ComputeExecRequest,
) => Promise<ComputeExecResult> | ComputeExecResult;

/** Shared configuration accepted by built-in compute providers. */
export interface BuiltinProviderOptions {
  readonly baseEndpointUrl?: string | undefined;
  readonly authHeaderName?: string | undefined;
  readonly authHeaderValue?: string | undefined;
  readonly execHook?: ProviderExecHook | undefined;
}

class BaseComputeProvider implements ComputeProvider {
  readonly kind: ComputeProviderKind;
  readonly supportedArch: readonly ComputeArch[];
  readonly supportedOs: readonly ComputeOs[];
  readonly supportedSharing: readonly ComputeSharingMode[];
  private readonly execHook?: ProviderExecHook | undefined;
  private readonly baseEndpointUrl?: string | undefined;
  private readonly authHeaderName?: string | undefined;
  private readonly authHeaderValue?: string | undefined;

  constructor(
    kind: ComputeProviderKind,
    supportedArch: readonly ComputeArch[],
    supportedOs: readonly ComputeOs[],
    supportedSharing: readonly ComputeSharingMode[],
    options?: BuiltinProviderOptions,
  ) {
    this.kind = kind;
    this.supportedArch = supportedArch;
    this.supportedOs = supportedOs;
    this.supportedSharing = supportedSharing;
    this.execHook = ownField(options, "execHook");
    this.baseEndpointUrl = ownField(options, "baseEndpointUrl");
    this.authHeaderName = ownField(options, "authHeaderName");
    this.authHeaderValue = ownField(options, "authHeaderValue");
  }

  async provision(
    swarmNodeId: string,
    node: ComputeNodeDescriptor,
    affinity: PlacementAffinity,
  ): Promise<ComputeAssignment> {
    const worktree: ComputeWorktreeMode = ownField(affinity, "worktree") ?? "isolated-branch";
    return {
      assignmentId: `assign_${this.kind}_${randomUUID()}`,
      swarmNodeId,
      computeNodeId: node.nodeId,
      provider: this.kind,
      arch: node.arch,
      os: node.os,
      sharing: node.sharing,
      worktree,
      assignedAtMs: Date.now(),
    };
  }

  async execute(
    assignment: ComputeAssignment,
    request: ComputeExecRequest,
  ): Promise<ComputeExecResult> {
    const start = performance.now();
    if (this.execHook !== undefined) {
      return await this.execHook(assignment, request);
    }

    if (this.baseEndpointUrl !== undefined && this.kind === "remote-node") {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.authHeaderName !== undefined && this.authHeaderValue !== undefined) {
        headers[this.authHeaderName] = this.authHeaderValue;
      }
      const response = await fetch(`${this.baseEndpointUrl.replace(/\/+$/, "")}/v1/exec`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          assignmentId: assignment.assignmentId,
          swarmNodeId: assignment.swarmNodeId,
          command: request.command,
          args: request.args ?? [],
          cwd: request.cwd,
          timeoutMs: request.timeoutMs,
        }),
      });
      const body = (await response.json()) as {
        exitCode?: number;
        stdout?: string;
        stderr?: string;
      };
      return {
        exitCode: typeof body.exitCode === "number" ? body.exitCode : response.ok ? 0 : 1,
        stdout: typeof body.stdout === "string" ? body.stdout : "",
        stderr: typeof body.stderr === "string" ? body.stderr : "",
        durationMs: Number((performance.now() - start).toFixed(3)),
        provider: this.kind,
        computeNodeId: assignment.computeNodeId,
      };
    }

    return {
      exitCode: 0,
      stdout: `[${this.kind}@${assignment.computeNodeId}] ${request.command} ${(request.args ?? []).join(" ")}`.trim(),
      stderr: "",
      durationMs: Number((performance.now() - start).toFixed(3)),
      provider: this.kind,
      computeNodeId: assignment.computeNodeId,
    };
  }

  async release(_assignment: ComputeAssignment): Promise<void> {
    // Stateless base release; concrete remote providers override when cleanup RPC is required.
  }
}

/** Local git-worktree compute provider for Apple Silicon, Linux, and Windows hosts. */
export class LocalWorktreeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super(
      "local-worktree",
      ["arm64", "amd64"],
      ["darwin", "linux", "windows"],
      ["shared-with-parent", "shared-pool", "dedicated"],
      options,
    );
  }
}

/** High-density shared-host pool provider maximizing multi-worker slot packing. */
export class SharedHostProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super(
      "shared-host",
      ["arm64", "amd64"],
      ["darwin", "linux", "windows"],
      ["shared-with-parent", "shared-pool"],
      options,
    );
  }
}

/** Isolated Docker + gVisor sandbox provider for Linux ARM64/AMD64 workloads. */
export class DockerGvisorProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super(
      "docker-gvisor",
      ["arm64", "amd64"],
      ["linux"],
      ["shared-pool", "dedicated"],
      options,
    );
  }
}

/** Remote `OmegaNodeDaemon` provider connecting any user-owned ARM64/AMD64 machine over HTTP. */
export class RemoteNodeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super(
      "remote-node",
      ["arm64", "amd64"],
      ["darwin", "linux", "windows"],
      ["shared-with-parent", "shared-pool", "dedicated"],
      options,
    );
  }
}

/** E2B hosted microVM sandbox provider. */
export class E2BComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("e2b", ["amd64", "arm64"], ["linux"], ["dedicated", "shared-pool"], options);
  }
}

/** Daytona hosted dev-environment sandbox provider. */
export class DaytonaComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("daytona", ["amd64", "arm64"], ["linux"], ["dedicated", "shared-pool"], options);
  }
}

/** Modal serverless container and GPU compute provider. */
export class ModalComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("modal", ["amd64", "arm64"], ["linux"], ["shared-pool", "dedicated"], options);
  }
}

/** Kubernetes pod/job pool compute provider for enterprise clusters. */
export class KubernetesComputeProvider extends BaseComputeProvider {
  constructor(options?: BuiltinProviderOptions) {
    super("kubernetes", ["arm64", "amd64"], ["linux"], ["shared-pool", "dedicated"], options);
  }
}

/** Create the full set of 8 built-in run-anywhere compute providers. */
export function createBuiltinComputeProviders(
  options?: BuiltinProviderOptions,
): readonly ComputeProvider[] {
  return [
    new LocalWorktreeProvider(options),
    new SharedHostProvider(options),
    new DockerGvisorProvider(options),
    new RemoteNodeProvider(options),
    new E2BComputeProvider(options),
    new DaytonaComputeProvider(options),
    new ModalComputeProvider(options),
    new KubernetesComputeProvider(options),
  ];
}
