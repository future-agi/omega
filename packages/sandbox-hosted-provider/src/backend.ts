/**
 * @module backend
 *
 * The narrow seam between the shared provider logic and one hosted service. A backend knows how to
 * boot a sandbox, run ONE shell script in it, move bytes in and out, and delete the sandbox. It
 * knows nothing about workspaces, path confinement, env allowlists, timeouts, output caps or
 * evidence: `provider.ts` owns all of that, so the services cannot drift apart on contract
 * behaviour. Optional lifecycle hooks (`pause`, `hibernate`, `resume`, `snapshot`, `fork`,
 * `getPreviewUrl`, `getMetrics`, `runCode`, `getInfo`, `listSandboxes`) allow higher-level
 * clients and CLIs to drive rich stateful capabilities when a backend supports them.
 */

/** One live output chunk emitted by a streaming backend during command execution. */
export interface HostedRunOutputChunk {
  readonly stream: "stdout" | "stderr";
  readonly data: string;
}

/** One shell-script run, as the backend must execute it (`sh -c <script>`). */
export interface HostedRunRequest {
  /** POSIX shell text. Never contains credential values: those travel in `env`. */
  readonly script: string;
  /** Environment for the script. Values may be secrets; a backend must never log them. */
  readonly env: Readonly<Record<string, string>>;
  /** The service's own deadline for this call, in seconds. It is a backstop behind the script's own `timeout`. */
  readonly timeoutSec: number;
  /** Aborts the call from outside. */
  readonly signal?: AbortSignal;
}

/** Extended run request for backends that support live stdout/stderr streaming via `runStreaming`. */
export interface HostedStreamingRunRequest extends HostedRunRequest {
  /** Optional live output observer for backends that support real-time streaming. */
  readonly onOutput?: (chunk: HostedRunOutputChunk) => void;
}

/** What a backend returns: the script's merged output and exit status. */
export interface HostedRunResult {
  readonly exitCode: number;
  /** Everything the script printed. The provider's wrapper frames its own markers inside it. */
  readonly output: string;
  /** True when the service itself ended the call at its deadline. */
  readonly serviceTimedOut?: boolean;
}

/** Metadata summary of one hosted sandbox returned by `getInfo` or `listSandboxes`. */
export interface HostedSandboxInfo {
  readonly id: string;
  readonly service: string;
  readonly state: string;
  readonly name?: string;
  readonly template?: string;
  readonly startedAt?: string;
  readonly isolationStatement?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

/** Metadata for one point-in-time sandbox snapshot. */
export interface HostedSnapshotInfo {
  readonly id: string;
  readonly sandboxId: string;
  readonly name?: string;
  readonly createdAt?: string;
  readonly sizeBytes?: number;
}

/** One live preview or tunnel URL bound to a port inside a sandbox. */
export interface HostedPreviewUrl {
  readonly sandboxId: string;
  readonly port: number;
  readonly url: string;
  readonly expiresAt?: string;
}

/** Host-observed resource metrics for one sandbox. */
export interface HostedSandboxMetrics {
  readonly sandboxId: string;
  readonly cpuPercent?: number;
  readonly memoryUsedBytes?: number;
  readonly memoryLimitBytes?: number;
  readonly diskUsedBytes?: number;
  readonly diskLimitBytes?: number;
  readonly sampledAt?: string;
}

/** One rich artifact emitted by a stateful code interpreter cell (chart, image, HTML, JSON, table). */
export interface HostedCodeArtifact {
  readonly mimeType: string;
  readonly data: string;
  readonly encoding?: "utf8" | "base64";
  readonly title?: string;
}

/** Result from a stateful in-sandbox code interpreter execution (`runCode`). */
export interface HostedCodeResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly result?: unknown;
  readonly artifacts?: readonly HostedCodeArtifact[];
  readonly error?: string;
  readonly traceback?: string;
  readonly contextId?: string;
  readonly executionCount?: number;
}

/** One background daemon/process running inside a sandbox. */
export interface HostedProcessInfo {
  readonly id: string;
  readonly command: string;
  readonly status: "running" | "exited" | "stopped" | "failed" | string;
  readonly exitCode?: number;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly stdinOpen?: boolean;
}

/** One outbound credential-injection rule evaluated at the egress Auth Proxy (secrets never enter the sandbox). */
export interface HostedAuthProxyRule {
  readonly id?: string;
  readonly hostPattern: string;
  readonly authScheme: "bearer" | "header" | "aws_sigv4";
  readonly headerName?: string;
  readonly secretRef: string;
  readonly allowedMethods?: readonly string[];
  readonly pathPrefixes?: readonly string[];
  readonly awsRegion?: string;
  readonly awsService?: string;
}

/** Result of an outbound HTTP request routed through the sandbox Auth Proxy. */
export interface HostedAuthProxyResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly host: string;
  readonly injectedRuleId?: string;
}

/** One layer recorded during a declarative/Dockerfile sandbox image build. */
export interface HostedImageLayer {
  readonly index: number;
  readonly instruction: string;
  readonly digest: string;
  readonly cached: boolean;
  readonly durationMs?: number;
  readonly sizeBytes?: number;
}

/** One sandbox image entry in the workspace Image & Template Registry. */
export interface HostedImageRecord {
  readonly id: string;
  readonly name: string;
  readonly tag: string;
  readonly baseImage: string;
  readonly contentDigest: string;
  readonly dockerfile: string;
  readonly status: "building" | "ready" | "failed";
  readonly source: "frontier" | "custom";
  readonly description?: string;
  readonly packages?: readonly string[];
  readonly layers?: readonly HostedImageLayer[];
  readonly exposedPorts?: readonly number[];
  readonly gpuRequired?: boolean;
  readonly recommendedSize?: string;
  readonly warmPoolTarget?: number;
  readonly warmPoolReady?: number;
  readonly buildLogs?: readonly string[];
  readonly createdAt?: string;
}

/** Warm-pool telemetry for one template or custom image bucket. */
export interface HostedWarmPoolBucket {
  readonly imageOrTemplate: string;
  readonly target: number;
  readonly ready: number;
  readonly claims: number;
  readonly misses: number;
  readonly p50ClaimMs?: number;
  readonly p95ClaimMs?: number;
}

/** Aggregate warm-pool telemetry returned by the sandbox control plane. */
export interface HostedWarmPoolStatus {
  readonly totalReady: number;
  readonly totalTarget: number;
  readonly hitRate: number;
  readonly p50ClaimMs: number;
  readonly p95ClaimMs: number;
  readonly buckets: readonly HostedWarmPoolBucket[];
  readonly updatedAt?: string;
}

/** One published port or running HTTP service inside a sandbox. */
export interface HostedPortInfo {
  readonly id: string;
  readonly port: number;
  readonly protocol: string;
  readonly status: string;
  readonly previewUrl?: string;
  readonly hmr?: boolean;
}

/** One file or directory metadata row returned by `lsInfo` / `globInfo`. */
export interface HostedFileEntry {
  readonly path: string;
  readonly isDir: boolean;
  readonly sizeBytes?: number;
  readonly modifiedAt?: string;
}

/** One grep match inside a sandbox file. */
export interface HostedGrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/** Vertical live-resize request for CPU, memory, and optional GPU tier promotion/detachment. */
export interface HostedSandboxResizeInput {
  readonly cpu?: number;
  readonly memoryMb?: number;
  /** Pass a GPU tier (e.g. `"T4"`, `"L4"`, `"A10G"`, `"L40S"`, `"A100"`, `"H100"`) or `null` / `"none"` to detach. */
  readonly gpu?: string | null;
}

/** Resource profile snapshot before or after a live vertical resize. */
export interface HostedSandboxResourceProfile {
  readonly cpu: number;
  readonly memoryMb: number;
  readonly gpu?: string | null;
}

/** Receipt returned after live vertical upscale or downscale of a sandbox. */
export interface HostedSandboxResizeResult {
  readonly sandboxId: string;
  readonly previous: HostedSandboxResourceProfile;
  readonly current: HostedSandboxResourceProfile;
  readonly direction: "upscale" | "downscale" | "unchanged";
  readonly transitionEpochSec: number;
  readonly resizeDurationMs: number;
  readonly statePreserved: boolean;
  readonly hourlyRateUsd?: number;
}

/** Horizontal warm-pool autoscaler configuration for elastic scale-up, auto-pause, and scale-to-zero. */
export interface HostedWarmPoolAutoscalerPolicy {
  readonly imageOrTemplate?: string;
  readonly minWarm: number;
  readonly maxActive: number;
  readonly targetHeadroom: number;
  readonly idlePauseSec: number;
  readonly scaleDownCooldownSec: number;
}

/** One hosted service. */
export interface HostedBackend {
  /** The service name used in provider ids and errors, such as `omega`, `daytona`, `e2b`, `modal`, or `docker`. */
  readonly service: string;
  /** True when the service was configured to cut the sandbox off from the network. */
  readonly networkBlocked: boolean;
  /** Boot a sandbox and wait until it can take commands. Returns its id. */
  create(): Promise<string>;
  /** Run one script. Rejects only on transport or service failure; a non-zero exit is a result. */
  run(sandboxId: string, request: HostedRunRequest): Promise<HostedRunResult>;
  /** Run one script with optional real-time stdout/stderr chunk streaming. */
  runStreaming?(sandboxId: string, request: HostedStreamingRunRequest): Promise<HostedRunResult>;
  /** Write bytes to an absolute path, replacing any file there. The parent directory exists. */
  writeFile(sandboxId: string, path: string, bytes: Uint8Array): Promise<void>;
  /** Read the bytes at an absolute path. */
  readFile(sandboxId: string, path: string): Promise<Uint8Array>;
  /** Delete the sandbox. Deleting one that is already gone must succeed. */
  remove(sandboxId: string): Promise<void>;
  /** Read current metadata and isolation state of one sandbox. */
  getInfo?(sandboxId: string): Promise<HostedSandboxInfo>;
  /** List sandboxes accessible under the configured credentials. */
  listSandboxes?(): Promise<readonly HostedSandboxInfo[]>;
  /** Pause (freeze) a running sandbox. */
  pause?(sandboxId: string): Promise<void>;
  /** Hibernate a running sandbox (snapshot workspace and release compute). */
  hibernate?(sandboxId: string): Promise<void>;
  /** Resume a paused or hibernated sandbox. */
  resume?(sandboxId: string): Promise<void>;
  /** Capture a point-in-time snapshot of the sandbox workspace. */
  snapshot?(sandboxId: string, options?: { readonly name?: string }): Promise<HostedSnapshotInfo>;
  /** List snapshots recorded for a sandbox. */
  listSnapshots?(sandboxId: string): Promise<readonly HostedSnapshotInfo[]>;
  /** Restore a snapshot into a new sandbox and return the new sandbox id. */
  restoreSnapshot?(sandboxId: string, snapshotId: string): Promise<string>;
  /** Fork a sandbox (or one of its snapshots) into one or more new sandboxes. */
  fork?(sandboxId: string, options?: { readonly snapshotId?: string; readonly name?: string; readonly count?: number }): Promise<readonly string[]>;
  /** Obtain a live preview or tunnel URL for an in-sandbox service port. */
  getPreviewUrl?(sandboxId: string, port: number): Promise<HostedPreviewUrl>;
  /** List active ports/services exposed in the sandbox. */
  listPorts?(sandboxId: string): Promise<readonly HostedPortInfo[]>;
  /** Register or expose a container port for Bolt-grade live HTTPS preview (with optional HMR/WS). */
  exposePort?(sandboxId: string, port: number, options?: { readonly name?: string; readonly command?: string; readonly protocol?: "http" | "https" | "tcp"; readonly hmr?: boolean }): Promise<HostedPreviewUrl>;
  /** Mint a time-bounded signed file download URL (LangSmith `generateDownloadURL` parity). */
  generateDownloadUrl?(sandboxId: string, path: string, options?: { readonly ttlSeconds?: number }): Promise<{ readonly url: string; readonly expiresAt?: string }>;
  /** Read host-measured CPU, memory, and disk usage for a sandbox. */
  getMetrics?(sandboxId: string): Promise<HostedSandboxMetrics>;
  /** Run code in the sandbox's stateful code interpreter kernel. */
  runCode?(
    sandboxId: string,
    code: string,
    options?: { readonly language?: string; readonly contextId?: string; readonly timeoutSec?: number }
  ): Promise<HostedCodeResult>;
  /** Start a detached background process/daemon inside the sandbox. */
  startProcess?(
    sandboxId: string,
    command: string,
    options?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>>; readonly stdinOpen?: boolean }
  ): Promise<HostedProcessInfo>;
  /** List detached background processes inside the sandbox. */
  listProcesses?(sandboxId: string): Promise<readonly HostedProcessInfo[]>;
  /** Read buffered logs for one detached background process. */
  getProcessLogs?(sandboxId: string, processId: string, options?: { readonly tail?: number; readonly offset?: number }): Promise<string>;
  /** Stop or signal one detached background process. */
  stopProcess?(sandboxId: string, processId: string, signal?: string): Promise<void>;
  /** Write data to an open stdin stream of a detached background process. */
  writeProcessStdin?(sandboxId: string, processId: string, data: string, close?: boolean): Promise<void>;
  /** Read active Auth Proxy credential-injection rules for a sandbox. */
  getAuthProxyRules?(sandboxId: string): Promise<readonly HostedAuthProxyRule[]>;
  /** Configure outbound Auth Proxy credential-injection rules (secrets never enter the sandbox). */
  setAuthProxyRules?(sandboxId: string, rules: readonly HostedAuthProxyRule[]): Promise<readonly HostedAuthProxyRule[]>;
  /** Execute an outbound HTTP call via the sandbox Auth Proxy with proxy-side credential injection. */
  authProxyRequest?(
    sandboxId: string,
    request: { readonly url: string; readonly method?: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: string }
  ): Promise<HostedAuthProxyResponse>;
  /** Build and register a custom sandbox image from a declarative Dockerfile/spec. */
  buildImage?(input: {
    readonly name: string;
    readonly tag?: string;
    readonly dockerfile: string;
    readonly baseImage?: string;
    readonly exposedPorts?: readonly number[];
    readonly gpuRequired?: boolean;
    readonly warmPoolTarget?: number;
    readonly onLog?: (line: string) => void;
  }): Promise<HostedImageRecord>;
  /** List curated frontier templates and custom workspace images. */
  listImages?(): Promise<readonly HostedImageRecord[]>;
  /** Get one image record by id or name. */
  getImage?(imageId: string): Promise<HostedImageRecord>;
  /** Tag or promote a workspace image. */
  tagImage?(imageId: string, tag: string): Promise<HostedImageRecord>;
  /** Pre-warm warm-pool container slots for a specific image or template. */
  warmImage?(imageId: string, targetCount: number): Promise<HostedWarmPoolBucket>;
  /** Delete a custom workspace image. */
  deleteImage?(imageId: string): Promise<void>;
  /** Read live warm-pool capacity and claim latency telemetry. */
  getWarmPoolStatus?(): Promise<HostedWarmPoolStatus>;
  /** Configure horizontal warm-pool autoscaler policy (scale-up, idle auto-pause, scale-to-zero). */
  configureWarmPoolAutoscaler?(policy: HostedWarmPoolAutoscalerPolicy): Promise<HostedWarmPoolAutoscalerPolicy>;
  /** Vertically upscale or downscale CPU, memory, or GPU tier while preserving workspace and volume state. */
  resize?(sandboxId: string, input: HostedSandboxResizeInput): Promise<HostedSandboxResizeResult>;
}
