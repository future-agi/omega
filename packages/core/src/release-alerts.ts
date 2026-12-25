import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { alertDeliveryForConfiguredSink, alertDestinationOrigin, alertSendFailure, alertSendFailureText, alertSinkUnconfigured, postAlertHttpJson, storedAlertSinkDestination } from "./alert-http-post.js";
import { withFileStoreLock } from "./file-store-lock.js";
import { nowIso } from "./id.js";
import type {
  A2AAgentCardTrustProviderRotationAlertDelivery,
  A2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  A2AAgentCardTrustProviderRotationAlertSeverity,
  A2AAgentCardTrustProviderRotationAlertSink,
  A2AAgentCardTrustProviderRotationAlertSinkKind
} from "./a2a-client.js";
import type {
  AgentReleaseDeploymentDriftAlertDelivery,
  AgentReleaseDeploymentDriftAlertDeliveryPlan,
  AgentReleaseDeploymentDriftAlertSink,
  AgentReleaseDeploymentDriftSeverity
} from "./deployments.js";
import type {
  AgentReleaseScorecardAlertDelivery,
  AgentReleaseScorecardAlertDeliveryPlan,
  AgentReleaseScorecardAlertSink,
  AgentReleaseScorecardAlertSinkKind,
  AgentReleaseScorecardHistoryAlertSeverity
} from "./releases.js";
import type {
  AppProofBundleComparisonSeverity,
  AppProofBundleDriftAlertDelivery,
  AppProofBundleDriftAlertDeliveryPlan,
  AppProofBundleDriftAlertSink,
  AppProofBundleDriftAlertSinkKind
} from "./eval-registry.js";
import type { JsonObject, JsonValue } from "./types.js";
export type AgentReleaseScorecardAlertDispatchStatus = "delivered" | "failed" | "skipped" | "dry_run";
export type AgentReleaseDeploymentDriftAlertDispatchStatus = AgentReleaseScorecardAlertDispatchStatus;
export type AppProofBundleDriftAlertDispatchStatus = AgentReleaseScorecardAlertDispatchStatus;
export type A2AAgentCardTrustProviderRotationAlertDispatchStatus = AgentReleaseScorecardAlertDispatchStatus;

export interface AgentReleaseScorecardAlertHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: JsonObject;
  readonly body: JsonValue;
  readonly dedupeKey: string;
  readonly sinkKind: AgentReleaseScorecardAlertSinkKind;
}

export interface AgentReleaseScorecardAlertHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: string | undefined;
  readonly headers?: JsonObject | undefined;
}

export interface AgentReleaseScorecardAlertSendInput {
  readonly plan: AgentReleaseScorecardAlertDeliveryPlan;
  readonly sink: AgentReleaseScorecardAlertSink;
  readonly delivery: AgentReleaseScorecardAlertDelivery;
}

export interface AgentReleaseScorecardAlertSendResult {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly transport: "console" | "file" | "http" | "outbox" | "custom" | "dry_run";
  readonly target?: string | undefined;
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export type AgentReleaseScorecardAlertSender = (
  input: AgentReleaseScorecardAlertSendInput
) => Promise<AgentReleaseScorecardAlertSendResult> | AgentReleaseScorecardAlertSendResult;

export interface AgentReleaseScorecardAlertDispatchRecord {
  readonly id: string;
  readonly planId: string;
  readonly deliveryId: string;
  readonly alertId: string;
  readonly releaseId: string;
  readonly baselineReleaseId: string;
  readonly sinkId: string;
  readonly sinkKind: AgentReleaseScorecardAlertSinkKind;
  readonly target?: string | undefined;
  readonly severity: AgentReleaseScorecardHistoryAlertSeverity;
  readonly dedupeKey: string;
  readonly status: AgentReleaseScorecardAlertDispatchStatus;
  readonly attemptedAt: string;
  readonly durationMs?: number | undefined;
  readonly transport: AgentReleaseScorecardAlertSendResult["transport"];
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseScorecardAlertDispatchResult {
  readonly id: string;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly dispatchedAt: string;
  readonly dryRun: boolean;
  readonly fingerprint: string;
  readonly records: readonly AgentReleaseScorecardAlertDispatchRecord[];
  readonly summary: JsonObject;
}

export interface AgentReleaseScorecardAlertDispatchFilter {
  readonly planId?: string | undefined;
  readonly deliveryId?: string | undefined;
  readonly sinkId?: string | undefined;
  readonly status?: AgentReleaseScorecardAlertDispatchStatus | undefined;
  readonly limit?: number | undefined;
}

export interface AgentReleaseScorecardAlertDispatchStore {
  recordDispatch(result: AgentReleaseScorecardAlertDispatchResult): Promise<AgentReleaseScorecardAlertDispatchResult>;
  getDispatch(id: string): Promise<AgentReleaseScorecardAlertDispatchResult | undefined>;
  listDispatches(filter?: AgentReleaseScorecardAlertDispatchFilter): Promise<AgentReleaseScorecardAlertDispatchResult[]>;
}

export interface AgentReleaseScorecardAlertDispatcherOptions {
  readonly dispatchedAt?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly maxDeliveries?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly store?: AgentReleaseScorecardAlertDispatchStore | undefined;
  readonly senders?: Partial<Record<AgentReleaseScorecardAlertSinkKind, AgentReleaseScorecardAlertSender>> | undefined;
  readonly httpPost?: ((request: AgentReleaseScorecardAlertHttpRequest) => Promise<AgentReleaseScorecardAlertHttpResponse>) | undefined;
  readonly consoleWriter?: ((delivery: AgentReleaseScorecardAlertDelivery) => Promise<void> | void) | undefined; readonly sinks?: readonly AgentReleaseScorecardAlertSink[] | undefined;
}

export interface AgentReleaseDeploymentDriftAlertHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: JsonObject;
  readonly body: JsonValue;
  readonly dedupeKey: string;
  readonly sinkKind: AgentReleaseScorecardAlertSinkKind;
}

export interface AgentReleaseDeploymentDriftAlertHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: string | undefined;
  readonly headers?: JsonObject | undefined;
}

export interface AgentReleaseDeploymentDriftAlertSendInput {
  readonly plan: AgentReleaseDeploymentDriftAlertDeliveryPlan;
  readonly sink: AgentReleaseDeploymentDriftAlertSink;
  readonly delivery: AgentReleaseDeploymentDriftAlertDelivery;
}

export interface AgentReleaseDeploymentDriftAlertSendResult {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly transport: "console" | "file" | "http" | "outbox" | "custom" | "dry_run";
  readonly target?: string | undefined;
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export type AgentReleaseDeploymentDriftAlertSender = (
  input: AgentReleaseDeploymentDriftAlertSendInput
) => Promise<AgentReleaseDeploymentDriftAlertSendResult> | AgentReleaseDeploymentDriftAlertSendResult;

export interface AgentReleaseDeploymentDriftAlertDispatchRecord {
  readonly id: string;
  readonly planId: string;
  readonly deliveryId: string;
  readonly alertId: string;
  readonly releaseId: string;
  readonly reportId: string;
  readonly targetId?: string | undefined;
  readonly sinkId: string;
  readonly sinkKind: AgentReleaseScorecardAlertSinkKind;
  readonly target?: string | undefined;
  readonly severity: AgentReleaseDeploymentDriftSeverity;
  readonly dedupeKey: string;
  readonly status: AgentReleaseDeploymentDriftAlertDispatchStatus;
  readonly attemptedAt: string;
  readonly durationMs?: number | undefined;
  readonly transport: AgentReleaseDeploymentDriftAlertSendResult["transport"];
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseDeploymentDriftAlertDispatchResult {
  readonly id: string;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly dispatchedAt: string;
  readonly dryRun: boolean;
  readonly fingerprint: string;
  readonly records: readonly AgentReleaseDeploymentDriftAlertDispatchRecord[];
  readonly summary: JsonObject;
}

export interface AgentReleaseDeploymentDriftAlertDispatchFilter {
  readonly planId?: string | undefined;
  readonly deliveryId?: string | undefined;
  readonly sinkId?: string | undefined;
  readonly status?: AgentReleaseDeploymentDriftAlertDispatchStatus | undefined;
  readonly limit?: number | undefined;
}

export interface AgentReleaseDeploymentDriftAlertDispatchStore {
  recordDispatch(result: AgentReleaseDeploymentDriftAlertDispatchResult): Promise<AgentReleaseDeploymentDriftAlertDispatchResult>;
  getDispatch(id: string): Promise<AgentReleaseDeploymentDriftAlertDispatchResult | undefined>;
  listDispatches(filter?: AgentReleaseDeploymentDriftAlertDispatchFilter): Promise<AgentReleaseDeploymentDriftAlertDispatchResult[]>;
}

export interface AgentReleaseDeploymentDriftAlertDispatcherOptions {
  readonly dispatchedAt?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly maxDeliveries?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly store?: AgentReleaseDeploymentDriftAlertDispatchStore | undefined;
  readonly senders?: Partial<Record<AgentReleaseScorecardAlertSinkKind, AgentReleaseDeploymentDriftAlertSender>> | undefined;
  readonly httpPost?: ((request: AgentReleaseDeploymentDriftAlertHttpRequest) => Promise<AgentReleaseDeploymentDriftAlertHttpResponse>) | undefined;
  readonly consoleWriter?: ((delivery: AgentReleaseDeploymentDriftAlertDelivery) => Promise<void> | void) | undefined; readonly sinks?: readonly AgentReleaseDeploymentDriftAlertSink[] | undefined;
}

export interface AppProofBundleDriftAlertHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: JsonObject;
  readonly body: JsonValue;
  readonly dedupeKey: string;
  readonly sinkKind: AppProofBundleDriftAlertSinkKind;
}

export interface AppProofBundleDriftAlertHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: string | undefined;
  readonly headers?: JsonObject | undefined;
}

export interface AppProofBundleDriftAlertSendInput {
  readonly plan: AppProofBundleDriftAlertDeliveryPlan;
  readonly sink: AppProofBundleDriftAlertSink;
  readonly delivery: AppProofBundleDriftAlertDelivery;
}

export interface AppProofBundleDriftAlertSendResult {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly transport: "console" | "file" | "http" | "outbox" | "custom" | "dry_run";
  readonly target?: string | undefined;
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export type AppProofBundleDriftAlertSender = (
  input: AppProofBundleDriftAlertSendInput
) => Promise<AppProofBundleDriftAlertSendResult> | AppProofBundleDriftAlertSendResult;

export interface AppProofBundleDriftAlertDispatchRecord {
  readonly id: string;
  readonly planId: string;
  readonly deliveryId: string;
  readonly alertId: string;
  readonly bundleId: string;
  readonly proofId?: string | undefined;
  readonly baselineRecordId: string;
  readonly candidateRecordId: string;
  readonly agentId?: string | undefined;
  readonly workflowId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly sinkId: string;
  readonly sinkKind: AppProofBundleDriftAlertSinkKind;
  readonly target?: string | undefined;
  readonly severity: AppProofBundleComparisonSeverity;
  readonly dedupeKey: string;
  readonly status: AppProofBundleDriftAlertDispatchStatus;
  readonly attemptedAt: string;
  readonly durationMs?: number | undefined;
  readonly transport: AppProofBundleDriftAlertSendResult["transport"];
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AppProofBundleDriftAlertDispatchResult {
  readonly id: string;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly dispatchedAt: string;
  readonly dryRun: boolean;
  readonly fingerprint: string;
  readonly records: readonly AppProofBundleDriftAlertDispatchRecord[];
  readonly summary: JsonObject;
}

export interface AppProofBundleDriftAlertDispatchFilter {
  readonly planId?: string | undefined;
  readonly deliveryId?: string | undefined;
  readonly sinkId?: string | undefined;
  readonly status?: AppProofBundleDriftAlertDispatchStatus | undefined;
  readonly limit?: number | undefined;
}

export interface AppProofBundleDriftAlertDispatchStore {
  recordDispatch(result: AppProofBundleDriftAlertDispatchResult): Promise<AppProofBundleDriftAlertDispatchResult>;
  getDispatch(id: string): Promise<AppProofBundleDriftAlertDispatchResult | undefined>;
  listDispatches(filter?: AppProofBundleDriftAlertDispatchFilter): Promise<AppProofBundleDriftAlertDispatchResult[]>;
}

export interface AppProofBundleDriftAlertDispatcherOptions {
  readonly dispatchedAt?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly maxDeliveries?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly store?: AppProofBundleDriftAlertDispatchStore | undefined;
  readonly senders?: Partial<Record<AppProofBundleDriftAlertSinkKind, AppProofBundleDriftAlertSender>> | undefined;
  readonly httpPost?: ((request: AppProofBundleDriftAlertHttpRequest) => Promise<AppProofBundleDriftAlertHttpResponse>) | undefined;
  readonly consoleWriter?: ((delivery: AppProofBundleDriftAlertDelivery) => Promise<void> | void) | undefined; readonly sinks?: readonly AppProofBundleDriftAlertSink[] | undefined;
}

export interface A2AAgentCardTrustProviderRotationAlertHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: JsonObject;
  readonly body: JsonValue;
  readonly dedupeKey: string;
  readonly sinkKind: A2AAgentCardTrustProviderRotationAlertSinkKind;
}

export interface A2AAgentCardTrustProviderRotationAlertHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: string | undefined;
  readonly headers?: JsonObject | undefined;
}

export interface A2AAgentCardTrustProviderRotationAlertSendInput {
  readonly plan: A2AAgentCardTrustProviderRotationAlertDeliveryPlan;
  readonly sink: A2AAgentCardTrustProviderRotationAlertSink;
  readonly delivery: A2AAgentCardTrustProviderRotationAlertDelivery;
}

export interface A2AAgentCardTrustProviderRotationAlertSendResult {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly transport: "console" | "file" | "http" | "outbox" | "custom" | "dry_run";
  readonly target?: string | undefined;
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export type A2AAgentCardTrustProviderRotationAlertSender = (
  input: A2AAgentCardTrustProviderRotationAlertSendInput
) => Promise<A2AAgentCardTrustProviderRotationAlertSendResult> | A2AAgentCardTrustProviderRotationAlertSendResult;

export interface A2AAgentCardTrustProviderRotationAlertDispatchRecord {
  readonly id: string;
  readonly planId: string;
  readonly deliveryId: string;
  readonly alertId: string;
  readonly alertCode: A2AAgentCardTrustProviderRotationAlertDelivery["alertCode"];
  readonly peerId?: string | undefined;
  readonly cardUrl?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: string | undefined;
  readonly sinkId: string;
  readonly sinkKind: A2AAgentCardTrustProviderRotationAlertSinkKind;
  readonly target?: string | undefined;
  readonly severity: A2AAgentCardTrustProviderRotationAlertSeverity;
  readonly dedupeKey: string;
  readonly status: A2AAgentCardTrustProviderRotationAlertDispatchStatus;
  readonly attemptedAt: string;
  readonly durationMs?: number | undefined;
  readonly transport: A2AAgentCardTrustProviderRotationAlertSendResult["transport"];
  readonly request?: JsonObject | undefined;
  readonly response?: JsonObject | undefined;
  readonly error?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface A2AAgentCardTrustProviderRotationAlertDispatchResult {
  readonly id: string;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly dispatchedAt: string;
  readonly dryRun: boolean;
  readonly fingerprint: string;
  readonly records: readonly A2AAgentCardTrustProviderRotationAlertDispatchRecord[];
  readonly summary: JsonObject;
}

export interface A2AAgentCardTrustProviderRotationAlertDispatchFilter {
  readonly planId?: string | undefined;
  readonly deliveryId?: string | undefined;
  readonly sinkId?: string | undefined;
  readonly peerId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: string | undefined;
  readonly alertCode?: A2AAgentCardTrustProviderRotationAlertDelivery["alertCode"] | undefined;
  readonly severity?: A2AAgentCardTrustProviderRotationAlertSeverity | undefined;
  readonly status?: A2AAgentCardTrustProviderRotationAlertDispatchStatus | undefined;
  readonly limit?: number | undefined;
}

export interface A2AAgentCardTrustProviderRotationAlertDispatchStore {
  recordDispatch(result: A2AAgentCardTrustProviderRotationAlertDispatchResult): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult>;
  getDispatch(id: string): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult | undefined>;
  listDispatches(filter?: A2AAgentCardTrustProviderRotationAlertDispatchFilter): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult[]>;
}

export interface A2AAgentCardTrustProviderRotationAlertDispatcherOptions {
  readonly dispatchedAt?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly maxDeliveries?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly store?: A2AAgentCardTrustProviderRotationAlertDispatchStore | undefined;
  readonly senders?: Partial<Record<A2AAgentCardTrustProviderRotationAlertSinkKind, A2AAgentCardTrustProviderRotationAlertSender>> | undefined;
  readonly httpPost?: ((request: A2AAgentCardTrustProviderRotationAlertHttpRequest) => Promise<A2AAgentCardTrustProviderRotationAlertHttpResponse>) | undefined;
  readonly consoleWriter?: ((delivery: A2AAgentCardTrustProviderRotationAlertDelivery) => Promise<void> | void) | undefined; readonly sinks?: readonly A2AAgentCardTrustProviderRotationAlertSink[] | undefined;
}

export class InMemoryAgentReleaseScorecardAlertDispatchStore implements AgentReleaseScorecardAlertDispatchStore {
  private readonly dispatches = new Map<string, AgentReleaseScorecardAlertDispatchResult>();

  async recordDispatch(result: AgentReleaseScorecardAlertDispatchResult): Promise<AgentReleaseScorecardAlertDispatchResult> {
    this.dispatches.set(result.id, result);
    return result;
  }

  async getDispatch(id: string): Promise<AgentReleaseScorecardAlertDispatchResult | undefined> {
    return this.dispatches.get(id);
  }

  async listDispatches(filter: AgentReleaseScorecardAlertDispatchFilter = {}): Promise<AgentReleaseScorecardAlertDispatchResult[]> {
    return filterAlertDispatches(Array.from(this.dispatches.values()), filter);
  }
}

export class FileAgentReleaseScorecardAlertDispatchStore implements AgentReleaseScorecardAlertDispatchStore {
  // Writers reload under the shared file lock; reads never mutate writer state.

  constructor(private readonly filePath: string) {}

  async recordDispatch(result: AgentReleaseScorecardAlertDispatchResult): Promise<AgentReleaseScorecardAlertDispatchResult> {
    return withFileStoreLock(this.filePath, "release scorecard alert dispatch store", async () => {
      const dispatches = await this.readDispatches();
      dispatches.set(result.id, result);
      await this.save(dispatches);
      return result;
    });
  }

  async getDispatch(id: string): Promise<AgentReleaseScorecardAlertDispatchResult | undefined> {
    const dispatches = await this.readDispatches();
    return dispatches.get(id);
  }

  async listDispatches(filter: AgentReleaseScorecardAlertDispatchFilter = {}): Promise<AgentReleaseScorecardAlertDispatchResult[]> {
    const dispatches = await this.readDispatches();
    return filterAlertDispatches(Array.from(dispatches.values()), filter);
  }

  private async readDispatches(): Promise<Map<string, AgentReleaseScorecardAlertDispatchResult>> {
    // Each call owns its map, including reads that overlap a pending write.
    const records = new Map<string, AgentReleaseScorecardAlertDispatchResult>();
    try {
      const parsed = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      if (isJsonObject(parsed) && Array.isArray(parsed.dispatches)) {
        for (const dispatch of parsed.dispatches) {
          if (isAlertDispatchResult(dispatch)) {
            records.set(dispatch.id, dispatch);
          }
        }
      } else if (Array.isArray(parsed)) {
        for (const dispatch of parsed) {
          if (isAlertDispatchResult(dispatch)) {
            records.set(dispatch.id, dispatch);
          }
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async save(records: Map<string, AgentReleaseScorecardAlertDispatchResult>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const dispatches = Array.from(records.values()).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, dispatches }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }
}

export class InMemoryAgentReleaseDeploymentDriftAlertDispatchStore implements AgentReleaseDeploymentDriftAlertDispatchStore {
  private readonly dispatches = new Map<string, AgentReleaseDeploymentDriftAlertDispatchResult>();

  async recordDispatch(result: AgentReleaseDeploymentDriftAlertDispatchResult): Promise<AgentReleaseDeploymentDriftAlertDispatchResult> {
    this.dispatches.set(result.id, result);
    return result;
  }

  async getDispatch(id: string): Promise<AgentReleaseDeploymentDriftAlertDispatchResult | undefined> {
    return this.dispatches.get(id);
  }

  async listDispatches(filter: AgentReleaseDeploymentDriftAlertDispatchFilter = {}): Promise<AgentReleaseDeploymentDriftAlertDispatchResult[]> {
    return filterDeploymentDriftAlertDispatches(Array.from(this.dispatches.values()), filter);
  }
}

export class FileAgentReleaseDeploymentDriftAlertDispatchStore implements AgentReleaseDeploymentDriftAlertDispatchStore {
  // Writers reload under the shared file lock; reads never mutate writer state.

  constructor(private readonly filePath: string) {}

  async recordDispatch(result: AgentReleaseDeploymentDriftAlertDispatchResult): Promise<AgentReleaseDeploymentDriftAlertDispatchResult> {
    return withFileStoreLock(this.filePath, "release deployment drift alert dispatch store", async () => {
      const dispatches = await this.readDispatches();
      dispatches.set(result.id, result);
      await this.save(dispatches);
      return result;
    });
  }

  async getDispatch(id: string): Promise<AgentReleaseDeploymentDriftAlertDispatchResult | undefined> {
    const dispatches = await this.readDispatches();
    return dispatches.get(id);
  }

  async listDispatches(filter: AgentReleaseDeploymentDriftAlertDispatchFilter = {}): Promise<AgentReleaseDeploymentDriftAlertDispatchResult[]> {
    const dispatches = await this.readDispatches();
    return filterDeploymentDriftAlertDispatches(Array.from(dispatches.values()), filter);
  }

  private async readDispatches(): Promise<Map<string, AgentReleaseDeploymentDriftAlertDispatchResult>> {
    // Each call owns its map, including reads that overlap a pending write.
    const records = new Map<string, AgentReleaseDeploymentDriftAlertDispatchResult>();
    try {
      const parsed = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const dispatches = isJsonObject(parsed) && Array.isArray(parsed.dispatches)
        ? parsed.dispatches
        : Array.isArray(parsed) ? parsed : [];
      for (const dispatch of dispatches) {
        if (isDeploymentDriftAlertDispatchResult(dispatch)) {
          records.set(dispatch.id, dispatch);
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async save(records: Map<string, AgentReleaseDeploymentDriftAlertDispatchResult>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const dispatches = Array.from(records.values()).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, dispatches }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }
}

export class InMemoryAppProofBundleDriftAlertDispatchStore implements AppProofBundleDriftAlertDispatchStore {
  private readonly dispatches = new Map<string, AppProofBundleDriftAlertDispatchResult>();

  async recordDispatch(result: AppProofBundleDriftAlertDispatchResult): Promise<AppProofBundleDriftAlertDispatchResult> {
    this.dispatches.set(result.id, result);
    return result;
  }

  async getDispatch(id: string): Promise<AppProofBundleDriftAlertDispatchResult | undefined> {
    return this.dispatches.get(id);
  }

  async listDispatches(filter: AppProofBundleDriftAlertDispatchFilter = {}): Promise<AppProofBundleDriftAlertDispatchResult[]> {
    return filterAppProofDriftAlertDispatches(Array.from(this.dispatches.values()), filter);
  }
}

export class FileAppProofBundleDriftAlertDispatchStore implements AppProofBundleDriftAlertDispatchStore {
  // Writers reload under the shared file lock; reads never mutate writer state.

  constructor(private readonly filePath: string) {}

  async recordDispatch(result: AppProofBundleDriftAlertDispatchResult): Promise<AppProofBundleDriftAlertDispatchResult> {
    return withFileStoreLock(this.filePath, "app proof drift alert dispatch store", async () => {
      const dispatches = await this.readDispatches();
      dispatches.set(result.id, result);
      await this.save(dispatches);
      return result;
    });
  }

  async getDispatch(id: string): Promise<AppProofBundleDriftAlertDispatchResult | undefined> {
    const dispatches = await this.readDispatches();
    return dispatches.get(id);
  }

  async listDispatches(filter: AppProofBundleDriftAlertDispatchFilter = {}): Promise<AppProofBundleDriftAlertDispatchResult[]> {
    const dispatches = await this.readDispatches();
    return filterAppProofDriftAlertDispatches(Array.from(dispatches.values()), filter);
  }

  private async readDispatches(): Promise<Map<string, AppProofBundleDriftAlertDispatchResult>> {
    // Each call owns its map, including reads that overlap a pending write.
    const records = new Map<string, AppProofBundleDriftAlertDispatchResult>();
    try {
      const parsed = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const dispatches = isJsonObject(parsed) && Array.isArray(parsed.dispatches)
        ? parsed.dispatches
        : Array.isArray(parsed) ? parsed : [];
      for (const dispatch of dispatches) {
        if (isAppProofDriftAlertDispatchResult(dispatch)) {
          records.set(dispatch.id, dispatch);
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async save(records: Map<string, AppProofBundleDriftAlertDispatchResult>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const dispatches = Array.from(records.values()).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, dispatches }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }
}

export class InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore implements A2AAgentCardTrustProviderRotationAlertDispatchStore {
  private readonly dispatches = new Map<string, A2AAgentCardTrustProviderRotationAlertDispatchResult>();

  async recordDispatch(
    result: A2AAgentCardTrustProviderRotationAlertDispatchResult
  ): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult> {
    this.dispatches.set(result.id, result);
    return result;
  }

  async getDispatch(id: string): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult | undefined> {
    return this.dispatches.get(id);
  }

  async listDispatches(
    filter: A2AAgentCardTrustProviderRotationAlertDispatchFilter = {}
  ): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult[]> {
    return filterA2ATrustRotationAlertDispatches(Array.from(this.dispatches.values()), filter);
  }
}

export class FileA2AAgentCardTrustProviderRotationAlertDispatchStore implements A2AAgentCardTrustProviderRotationAlertDispatchStore {
  // Writers reload under the shared file lock; reads never mutate writer state.

  constructor(private readonly filePath: string) {}

  async recordDispatch(
    result: A2AAgentCardTrustProviderRotationAlertDispatchResult
  ): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult> {
    return withFileStoreLock(this.filePath, "A2A trust rotation alert dispatch store", async () => {
      const dispatches = await this.readDispatches();
      dispatches.set(result.id, result);
      await this.save(dispatches);
      return result;
    });
  }

  async getDispatch(id: string): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult | undefined> {
    const dispatches = await this.readDispatches();
    return dispatches.get(id);
  }

  async listDispatches(
    filter: A2AAgentCardTrustProviderRotationAlertDispatchFilter = {}
  ): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult[]> {
    const dispatches = await this.readDispatches();
    return filterA2ATrustRotationAlertDispatches(Array.from(dispatches.values()), filter);
  }

  private async readDispatches(): Promise<Map<string, A2AAgentCardTrustProviderRotationAlertDispatchResult>> {
    // Each call owns its map, including reads that overlap a pending write.
    const records = new Map<string, A2AAgentCardTrustProviderRotationAlertDispatchResult>();
    try {
      const parsed = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const dispatches = isJsonObject(parsed) && Array.isArray(parsed.dispatches)
        ? parsed.dispatches
        : Array.isArray(parsed) ? parsed : [];
      for (const dispatch of dispatches) {
        if (isA2ATrustRotationAlertDispatchResult(dispatch)) {
          records.set(dispatch.id, dispatch);
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async save(records: Map<string, A2AAgentCardTrustProviderRotationAlertDispatchResult>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const dispatches = Array.from(records.values()).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, dispatches }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }
}

export async function dispatchAgentReleaseScorecardAlertDeliveryPlan(
  plan: AgentReleaseScorecardAlertDeliveryPlan,
  options: AgentReleaseScorecardAlertDispatcherOptions = {}
): Promise<AgentReleaseScorecardAlertDispatchResult> {
  const dispatchedAt = options.dispatchedAt ?? nowIso();
  const dryRun = options.dryRun ?? true;
  const deliveries = options.maxDeliveries !== undefined && options.maxDeliveries > 0
    ? plan.deliveries.slice(0, options.maxDeliveries)
    : plan.deliveries;
  const records: AgentReleaseScorecardAlertDispatchRecord[] = [];
  for (const delivery of deliveries) {
    const resolved = alertDeliveryForConfiguredSink(delivery, plan.sinks, options.sinks); const sink = resolved?.sink;
    if (sink === undefined || alertSinkUnconfigured(sink, options.sinks, options.senders)) {
      records.push(alertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: false,
        skipped: true,
        transport: "custom",
        error: sink === undefined ? `Alert sink not found: ${delivery.sinkId}` : `Alert sink not configured: ${delivery.sinkId}; a stored plan keeps only the destination origin, so pass the configured sinks`
      }));
      continue;
    }
    if (dryRun) {
      records.push(alertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: true,
        transport: "dry_run",
        target: delivery.target,
        metadata: { sinkId: sink.id, dryRun: true }
      }));
      continue;
    }
    const start = Date.now();
    const sendResult = await sendAlertDelivery({ plan, sink, delivery: resolved?.delivery ?? delivery }, options);
    records.push(alertDispatchRecord(plan, delivery, dispatchedAt, sendResult, Date.now() - start));
  }
  const summary = summarizeAlertDispatchRecords(records, dryRun);
  const fingerprint = stableFingerprint(cleanObject({
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    records: records.map((record) => cleanObject({
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      status: record.status,
      transport: record.transport,
      dedupeKey: record.dedupeKey,
      target: record.target
    })),
    summary
  }));
  const result = cleanObject({
    id: `scorecard_alert_dispatch_${fingerprint.slice(0, 16)}`,
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    fingerprint,
    records: toJsonValue(records),
    summary
  }) as unknown as AgentReleaseScorecardAlertDispatchResult;
  await options.store?.recordDispatch(result);
  return result;
}

export function summarizeAgentReleaseScorecardAlertDispatchResult(result: AgentReleaseScorecardAlertDispatchResult): JsonObject {
  return cleanObject({
    id: result.id,
    planId: result.planId,
    dispatchedAt: result.dispatchedAt,
    dryRun: result.dryRun,
    fingerprint: result.fingerprint,
    records: result.records.length,
    summary: result.summary,
    topRecords: result.records.slice(0, 10).map((record) => cleanObject({
      id: record.id,
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      sinkKind: record.sinkKind,
      status: record.status,
      transport: record.transport,
      releaseId: record.releaseId,
      severity: record.severity,
      error: record.error
    }))
  });
}

export function formatAgentReleaseScorecardAlertDispatchResult(result: AgentReleaseScorecardAlertDispatchResult): string {
  const delivered = numberFromJson(result.summary, "delivered");
  const failed = numberFromJson(result.summary, "failed");
  const dryRuns = numberFromJson(result.summary, "dryRun");
  return [
    `Omega release alert dispatch: ${result.records.length} attempts`,
    `Plan: ${result.planId}`,
    `Delivered: ${delivered}`,
    `Failed: ${failed}`,
    `Dry run: ${dryRuns}`,
    ...result.records.slice(0, 12).map((record) =>
      `- ${record.status.toUpperCase()} ${record.sinkKind} ${record.releaseId}: ${record.dedupeKey}${record.error ? ` (${record.error})` : ""}`
    )
  ].join("\n");
}

export async function dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(
  plan: AgentReleaseDeploymentDriftAlertDeliveryPlan,
  options: AgentReleaseDeploymentDriftAlertDispatcherOptions = {}
): Promise<AgentReleaseDeploymentDriftAlertDispatchResult> {
  const dispatchedAt = options.dispatchedAt ?? nowIso();
  const dryRun = options.dryRun ?? true;
  const deliveries = options.maxDeliveries !== undefined && options.maxDeliveries > 0
    ? plan.deliveries.slice(0, options.maxDeliveries)
    : plan.deliveries;
  const records: AgentReleaseDeploymentDriftAlertDispatchRecord[] = [];
  for (const delivery of deliveries) {
    const resolved = alertDeliveryForConfiguredSink(delivery, plan.sinks, options.sinks); const sink = resolved?.sink;
    if (sink === undefined || alertSinkUnconfigured(sink, options.sinks, options.senders)) {
      records.push(deploymentDriftAlertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: false,
        skipped: true,
        transport: "custom",
        error: sink === undefined ? `Deployment drift alert sink not found: ${delivery.sinkId}` : `Alert sink not configured: ${delivery.sinkId}; a stored plan keeps only the destination origin, so pass the configured sinks`
      }));
      continue;
    }
    if (dryRun) {
      records.push(deploymentDriftAlertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: true,
        transport: "dry_run",
        target: delivery.target,
        metadata: { sinkId: sink.id, dryRun: true }
      }));
      continue;
    }
    const start = Date.now();
    const sendResult = await sendDeploymentDriftAlertDelivery({ plan, sink, delivery: resolved?.delivery ?? delivery }, options);
    records.push(deploymentDriftAlertDispatchRecord(plan, delivery, dispatchedAt, sendResult, Date.now() - start));
  }
  const summary = summarizeDeploymentDriftAlertDispatchRecords(records, dryRun);
  const fingerprint = stableFingerprint(cleanObject({
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    records: records.map((record) => cleanObject({
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      status: record.status,
      transport: record.transport,
      dedupeKey: record.dedupeKey,
      target: record.target
    })),
    summary
  }));
  const result = cleanObject({
    id: `deployment_drift_alert_dispatch_${fingerprint.slice(0, 16)}`,
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    fingerprint,
    records: toJsonValue(records),
    summary
  }) as unknown as AgentReleaseDeploymentDriftAlertDispatchResult;
  await options.store?.recordDispatch(result);
  return result;
}

export function summarizeAgentReleaseDeploymentDriftAlertDispatchResult(
  result: AgentReleaseDeploymentDriftAlertDispatchResult
): JsonObject {
  return cleanObject({
    id: result.id,
    planId: result.planId,
    dispatchedAt: result.dispatchedAt,
    dryRun: result.dryRun,
    fingerprint: result.fingerprint,
    records: result.records.length,
    summary: result.summary,
    topRecords: result.records.slice(0, 10).map((record) => cleanObject({
      id: record.id,
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      sinkKind: record.sinkKind,
      status: record.status,
      transport: record.transport,
      releaseId: record.releaseId,
      reportId: record.reportId,
      targetId: record.targetId,
      severity: record.severity,
      error: record.error
    }))
  });
}

export function formatAgentReleaseDeploymentDriftAlertDispatchResult(result: AgentReleaseDeploymentDriftAlertDispatchResult): string {
  const delivered = numberFromJson(result.summary, "delivered");
  const failed = numberFromJson(result.summary, "failed");
  const dryRuns = numberFromJson(result.summary, "dryRun");
  return [
    `Omega release deployment drift alert dispatch: ${result.records.length} attempts`,
    `Plan: ${result.planId}`,
    `Delivered: ${delivered}`,
    `Failed: ${failed}`,
    `Dry run: ${dryRuns}`,
    ...result.records.slice(0, 12).map((record) =>
      `- ${record.status.toUpperCase()} ${record.sinkKind} ${record.releaseId}/${record.reportId}: ${record.dedupeKey}${record.error ? ` (${record.error})` : ""}`
    )
  ].join("\n");
}

export async function dispatchAppProofBundleDriftAlertDeliveryPlan(
  plan: AppProofBundleDriftAlertDeliveryPlan,
  options: AppProofBundleDriftAlertDispatcherOptions = {}
): Promise<AppProofBundleDriftAlertDispatchResult> {
  const dispatchedAt = options.dispatchedAt ?? nowIso();
  const dryRun = options.dryRun ?? true;
  const deliveries = options.maxDeliveries !== undefined && options.maxDeliveries > 0
    ? plan.deliveries.slice(0, options.maxDeliveries)
    : plan.deliveries;
  const records: AppProofBundleDriftAlertDispatchRecord[] = [];
  for (const delivery of deliveries) {
    const resolved = alertDeliveryForConfiguredSink(delivery, plan.sinks, options.sinks); const sink = resolved?.sink;
    if (sink === undefined || alertSinkUnconfigured(sink, options.sinks, options.senders)) {
      records.push(appProofDriftAlertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: false,
        skipped: true,
        transport: "custom",
        error: sink === undefined ? `App proof drift alert sink not found: ${delivery.sinkId}` : `Alert sink not configured: ${delivery.sinkId}; a stored plan keeps only the destination origin, so pass the configured sinks`
      }));
      continue;
    }
    if (dryRun) {
      records.push(appProofDriftAlertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: true,
        transport: "dry_run",
        target: delivery.target,
        metadata: { sinkId: sink.id, dryRun: true }
      }));
      continue;
    }
    const start = Date.now();
    const sendResult = await sendAppProofDriftAlertDelivery({ plan, sink, delivery: resolved?.delivery ?? delivery }, options);
    records.push(appProofDriftAlertDispatchRecord(plan, delivery, dispatchedAt, sendResult, Date.now() - start));
  }
  const summary = summarizeAppProofDriftAlertDispatchRecords(records, dryRun);
  const fingerprint = stableFingerprint(cleanObject({
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    records: records.map((record) => cleanObject({
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      status: record.status,
      transport: record.transport,
      dedupeKey: record.dedupeKey,
      target: record.target
    })),
    summary
  }));
  const result = cleanObject({
    id: `appproof_alert_dispatch_${fingerprint.slice(0, 16)}`,
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    fingerprint,
    records: toJsonValue(records),
    summary
  }) as unknown as AppProofBundleDriftAlertDispatchResult;
  await options.store?.recordDispatch(result);
  return result;
}

export function summarizeAppProofBundleDriftAlertDispatchResult(result: AppProofBundleDriftAlertDispatchResult): JsonObject {
  return cleanObject({
    id: result.id,
    planId: result.planId,
    dispatchedAt: result.dispatchedAt,
    dryRun: result.dryRun,
    fingerprint: result.fingerprint,
    records: result.records.length,
    summary: result.summary,
    topRecords: result.records.slice(0, 10).map((record) => cleanObject({
      id: record.id,
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      sinkKind: record.sinkKind,
      status: record.status,
      transport: record.transport,
      bundleId: record.bundleId,
      candidateRecordId: record.candidateRecordId,
      severity: record.severity,
      error: record.error
    }))
  });
}

export function formatAppProofBundleDriftAlertDispatchResult(result: AppProofBundleDriftAlertDispatchResult): string {
  const delivered = numberFromJson(result.summary, "delivered");
  const failed = numberFromJson(result.summary, "failed");
  const dryRuns = numberFromJson(result.summary, "dryRun");
  return [
    `Omega app proof drift alert dispatch: ${result.records.length} attempts`,
    `Plan: ${result.planId}`,
    `Delivered: ${delivered}`,
    `Failed: ${failed}`,
    `Dry run: ${dryRuns}`,
    ...result.records.slice(0, 12).map((record) =>
      `- ${record.status.toUpperCase()} ${record.sinkKind} ${record.bundleId}/${record.candidateRecordId}: ${record.dedupeKey}${record.error ? ` (${record.error})` : ""}`
    )
  ].join("\n");
}

export async function dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(
  plan: A2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  options: A2AAgentCardTrustProviderRotationAlertDispatcherOptions = {}
): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult> {
  const maxDeliveries = options.maxDeliveries;
  if (maxDeliveries !== undefined && (!Number.isInteger(maxDeliveries) || maxDeliveries < 0)) {
    throw new Error("Invalid maxDeliveries. Use a non-negative integer or omit it.");
  }
  const dispatchedAt = options.dispatchedAt ?? nowIso();
  const dryRun = options.dryRun ?? true;
  const deliveries = maxDeliveries !== undefined && maxDeliveries > 0
    ? plan.deliveries.slice(0, maxDeliveries)
    : plan.deliveries;
  const records: A2AAgentCardTrustProviderRotationAlertDispatchRecord[] = [];
  for (const delivery of deliveries) {
    const resolved = alertDeliveryForConfiguredSink(delivery, plan.sinks, options.sinks); const sink = resolved?.sink;
    if (sink === undefined || alertSinkUnconfigured(sink, options.sinks, options.senders)) {
      records.push(a2aTrustRotationAlertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: false,
        skipped: true,
        transport: "custom",
        error: sink === undefined ? `A2A trust rotation alert sink not found: ${delivery.sinkId}` : `Alert sink not configured: ${delivery.sinkId}; a stored plan keeps only the destination origin, so pass the configured sinks`
      }));
      continue;
    }
    if (maxDeliveries === 0) {
      records.push(a2aTrustRotationAlertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: false,
        skipped: true,
        transport: "custom",
        error: "Delivery skipped: maxDeliveries is 0. Increase maxDeliveries to send alerts."
      }));
      continue;
    }
    if (dryRun) {
      records.push(a2aTrustRotationAlertDispatchRecord(plan, delivery, dispatchedAt, {
        ok: true,
        transport: "dry_run",
        target: delivery.target,
        metadata: { sinkId: sink.id, dryRun: true }
      }));
      continue;
    }
    const start = Date.now();
    const sendResult = await sendA2ATrustRotationAlertDelivery({ plan, sink, delivery: resolved?.delivery ?? delivery }, options);
    records.push(a2aTrustRotationAlertDispatchRecord(plan, delivery, dispatchedAt, sendResult, Date.now() - start));
  }
  const summary = summarizeA2ATrustRotationAlertDispatchRecords(records, dryRun);
  const fingerprint = stableFingerprint(cleanObject({
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    records: records.map((record) => cleanObject({
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      status: record.status,
      transport: record.transport,
      dedupeKey: record.dedupeKey,
      target: record.target
    })),
    summary
  }));
  const result = cleanObject({
    id: `a2a_trust_rotation_alert_dispatch_${fingerprint.slice(0, 16)}`,
    planId: plan.id,
    planFingerprint: plan.fingerprint,
    dispatchedAt,
    dryRun,
    fingerprint,
    records: toJsonValue(records),
    summary
  }) as unknown as A2AAgentCardTrustProviderRotationAlertDispatchResult;
  await options.store?.recordDispatch(result);
  return result;
}

export function summarizeA2AAgentCardTrustProviderRotationAlertDispatchResult(
  result: A2AAgentCardTrustProviderRotationAlertDispatchResult
): JsonObject {
  return cleanObject({
    id: result.id,
    planId: result.planId,
    dispatchedAt: result.dispatchedAt,
    dryRun: result.dryRun,
    fingerprint: result.fingerprint,
    records: result.records.length,
    summary: result.summary,
    topRecords: result.records.slice(0, 10).map((record) => cleanObject({
      id: record.id,
      deliveryId: record.deliveryId,
      sinkId: record.sinkId,
      sinkKind: record.sinkKind,
      status: record.status,
      transport: record.transport,
      alertCode: record.alertCode,
      peerId: record.peerId,
      releaseId: record.releaseId,
      severity: record.severity,
      error: record.error
    }))
  });
}

export function formatA2AAgentCardTrustProviderRotationAlertDispatchResult(
  result: A2AAgentCardTrustProviderRotationAlertDispatchResult
): string {
  const delivered = numberFromJson(result.summary, "delivered");
  const failed = numberFromJson(result.summary, "failed");
  const dryRuns = numberFromJson(result.summary, "dryRun");
  return [
    `A2A trust rotation alert dispatch: ${result.records.length} attempts`,
    `Plan: ${result.planId}`,
    `Delivered: ${delivered}`,
    `Failed: ${failed}`,
    `Dry run: ${dryRuns}`,
    ...result.records.slice(0, 12).map((record) =>
      `- ${record.status.toUpperCase()} ${record.sinkKind} ${record.peerId ?? "unknown-peer"}: ${record.dedupeKey}${record.error ? ` (${record.error})` : ""}`
    )
  ].join("\n");
}

async function sendA2ATrustRotationAlertDelivery(
  input: A2AAgentCardTrustProviderRotationAlertSendInput,
  options: A2AAgentCardTrustProviderRotationAlertDispatcherOptions
): Promise<A2AAgentCardTrustProviderRotationAlertSendResult> {
  const customSender = options.senders?.[input.delivery.sinkKind];
  if (customSender !== undefined) {
    return customSender(input);
  }
  switch (input.delivery.sinkKind) {
    case "console":
      await options.consoleWriter?.(input.delivery);
      return {
        ok: true,
        transport: "console",
        target: input.delivery.target,
        metadata: { sinkId: input.sink.id }
      };
    case "file":
      return writeA2ATrustRotationAlertOutbox(input, input.delivery.target ?? input.sink.target);
    case "webhook":
    case "team_chat":
    case "email":
    case "ticket":
    case "custom":
      return sendA2ATrustRotationHttpOrOutboxAlert(input, options);
  }
}

async function sendA2ATrustRotationHttpOrOutboxAlert(
  input: A2AAgentCardTrustProviderRotationAlertSendInput,
  options: A2AAgentCardTrustProviderRotationAlertDispatcherOptions
): Promise<A2AAgentCardTrustProviderRotationAlertSendResult> {
  const target = input.delivery.target ?? input.sink.target;
  if (target !== undefined && /^https?:\/\//.test(target)) {
    const request = a2aTrustRotationAlertHttpRequest(input, target);
    try {
      const response = options.httpPost !== undefined
        ? await options.httpPost(request)
        : await defaultAlertHttpPost(request, options.timeoutMs);
      return {
        ok: response.ok,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        response: cleanObject({
          ok: response.ok,
          status: response.status,
          body: response.body,
          headers: response.headers
        }),
        ...(response.ok ? {} : { error: alertSendFailureText(alertSendFailure(undefined, response)) })
      };
    } catch (error) {
      return {
        ok: false,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        error: alertSendFailureText(alertSendFailure(error))
      };
    }
  }
  const outboxPath = metadataString(input.sink.metadata, "outboxPath");
  if (outboxPath !== undefined) {
    return writeA2ATrustRotationAlertOutbox(input, outboxPath, "outbox");
  }
  return {
    ok: false,
    skipped: true,
    transport: "custom",
    target,
    error: `${input.delivery.sinkKind} sink requires an http(s) target, metadata.outboxPath, or a custom sender.`
  };
}

async function writeA2ATrustRotationAlertOutbox(
  input: A2AAgentCardTrustProviderRotationAlertSendInput,
  outboxPath: string | undefined,
  transport: "file" | "outbox" = "file"
): Promise<A2AAgentCardTrustProviderRotationAlertSendResult> {
  if (outboxPath === undefined || !outboxPath.trim()) {
    return {
      ok: false,
      skipped: true,
      transport,
      error: `${input.delivery.sinkKind} sink requires a file target.`
    };
  }
  const entry = a2aTrustRotationAlertOutboxEntry(input);
  await mkdir(path.dirname(outboxPath), { recursive: true });
  await appendJsonl(outboxPath, entry, { mode: 0o600 });
  return {
    ok: true,
    transport,
    target: outboxPath,
    request: cleanObject({ outboxPath, bytes: JSON.stringify(entry).length }),
    response: { ok: true }
  };
}

function a2aTrustRotationAlertDispatchRecord(
  plan: A2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  delivery: A2AAgentCardTrustProviderRotationAlertDelivery,
  attemptedAt: string,
  send: A2AAgentCardTrustProviderRotationAlertSendResult,
  durationMs?: number
): A2AAgentCardTrustProviderRotationAlertDispatchRecord {
  const status: A2AAgentCardTrustProviderRotationAlertDispatchStatus = send.transport === "dry_run"
    ? "dry_run"
    : send.skipped === true
      ? "skipped"
      : send.ok
        ? "delivered"
        : "failed";
  const id = `a2a_trust_rotation_alert_attempt_${stableFingerprint(cleanObject({
    planId: plan.id,
    deliveryId: delivery.id,
    sinkId: delivery.sinkId,
    attemptedAt,
    status
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    planId: plan.id,
    deliveryId: delivery.id,
    alertId: delivery.alertId,
    alertCode: delivery.alertCode,
    peerId: delivery.peerId,
    cardUrl: delivery.cardUrl,
    releaseId: delivery.releaseId,
    agentId: delivery.agentId,
    environment: delivery.environment,
    sinkId: delivery.sinkId,
    sinkKind: delivery.sinkKind,
    target: storedAlertDispatchTarget(delivery.sinkKind, send.transport, send.target ?? delivery.target),
    severity: delivery.severity,
    dedupeKey: delivery.dedupeKey,
    status,
    attemptedAt,
    durationMs,
    transport: send.transport,
    request: storedAlertDispatchRequest(send.request),
    response: send.response,
    error: send.error,
    metadata: send.metadata
  }) as unknown as A2AAgentCardTrustProviderRotationAlertDispatchRecord;
}

function a2aTrustRotationAlertHttpRequest(
  input: A2AAgentCardTrustProviderRotationAlertSendInput,
  target: string
): A2AAgentCardTrustProviderRotationAlertHttpRequest {
  return {
    url: target,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-omega-alert-dedupe-key": input.delivery.dedupeKey,
      "x-omega-alert-severity": input.delivery.severity,
      ...metadataHeaders(input.sink.metadata)
    },
    body: a2aTrustRotationAlertHttpBody(input),
    dedupeKey: input.delivery.dedupeKey,
    sinkKind: input.delivery.sinkKind
  };
}

function a2aTrustRotationAlertHttpBody(input: A2AAgentCardTrustProviderRotationAlertSendInput): JsonValue {
  const base = a2aTrustRotationAlertOutboxEntry(input);
  if (input.delivery.sinkKind === "team_chat") {
    return {
      text: `${input.delivery.severity.toUpperCase()} ${input.delivery.title}`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*${input.delivery.severity.toUpperCase()}* ${input.delivery.title}\n${input.delivery.message}`
          }
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Peer ${input.delivery.peerId ?? "unknown"} | Release ${input.delivery.releaseId ?? "unbound"} | Dedupe ${input.delivery.dedupeKey}`
            }
          ]
        }
      ],
      metadata: {
        event_type: "omega_a2a_trust_rotation_alert",
        event_payload: base
      }
    };
  }
  if (input.delivery.sinkKind === "ticket") {
    return {
      title: input.delivery.title,
      description: input.delivery.message,
      severity: input.delivery.severity,
      labels: ["omega", "a2a-trust-rotation-alert", input.delivery.alertCode],
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  if (input.delivery.sinkKind === "email") {
    return {
      to: input.delivery.target ?? input.sink.target ?? "",
      subject: input.delivery.title,
      text: input.delivery.message,
      severity: input.delivery.severity,
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  return base;
}

function a2aTrustRotationAlertOutboxEntry(input: A2AAgentCardTrustProviderRotationAlertSendInput): JsonObject {
  return cleanObject({
    kind: "omega.a2a_trust_rotation_alert",
    planId: input.plan.id,
    planFingerprint: input.plan.fingerprint,
    historyId: input.plan.historyId,
    sinkId: input.sink.id,
    sinkKind: input.sink.kind,
    ...storedAlertOutboxDestination(input.sink.kind, input.delivery.target ?? input.sink.target),
    deliveryId: input.delivery.id,
    alertId: input.delivery.alertId,
    alertCode: input.delivery.alertCode,
    severity: input.delivery.severity,
    peerId: input.delivery.peerId,
    cardUrl: input.delivery.cardUrl,
    releaseId: input.delivery.releaseId,
    agentId: input.delivery.agentId,
    environment: input.delivery.environment,
    title: input.delivery.title,
    message: input.delivery.message,
    dedupeKey: input.delivery.dedupeKey,
    cadence: input.delivery.cadence,
    createdAt: input.delivery.createdAt,
    metadata: input.delivery.metadata
  });
}

async function sendAlertDelivery(
  input: AgentReleaseScorecardAlertSendInput,
  options: AgentReleaseScorecardAlertDispatcherOptions
): Promise<AgentReleaseScorecardAlertSendResult> {
  const customSender = options.senders?.[input.delivery.sinkKind];
  if (customSender !== undefined) {
    return customSender(input);
  }
  switch (input.delivery.sinkKind) {
    case "console":
      await options.consoleWriter?.(input.delivery);
      return {
        ok: true,
        transport: "console",
        target: input.delivery.target,
        metadata: { sinkId: input.sink.id }
      };
    case "file":
      return writeAlertOutbox(input, input.delivery.target ?? input.sink.target);
    case "webhook":
    case "team_chat":
    case "email":
    case "ticket":
    case "custom":
      return sendHttpOrOutboxAlert(input, options);
  }
}

async function sendHttpOrOutboxAlert(
  input: AgentReleaseScorecardAlertSendInput,
  options: AgentReleaseScorecardAlertDispatcherOptions
): Promise<AgentReleaseScorecardAlertSendResult> {
  const target = input.delivery.target ?? input.sink.target;
  if (target !== undefined && /^https?:\/\//.test(target)) {
    const request = alertHttpRequest(input, target);
    try {
      const response = options.httpPost !== undefined
        ? await options.httpPost(request)
        : await defaultAlertHttpPost(request, options.timeoutMs);
      return {
        ok: response.ok,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        response: cleanObject({
          ok: response.ok,
          status: response.status,
          body: response.body,
          headers: response.headers
        }),
        ...(response.ok ? {} : { error: alertSendFailureText(alertSendFailure(undefined, response)) })
      };
    } catch (error) {
      return {
        ok: false,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        error: alertSendFailureText(alertSendFailure(error))
      };
    }
  }
  const outboxPath = metadataString(input.sink.metadata, "outboxPath");
  if (outboxPath !== undefined) {
    return writeAlertOutbox(input, outboxPath, "outbox");
  }
  return {
    ok: false,
    skipped: true,
    transport: "custom",
    target,
    error: `${input.delivery.sinkKind} sink requires an http(s) target, metadata.outboxPath, or a custom sender.`
  };
}

async function writeAlertOutbox(
  input: AgentReleaseScorecardAlertSendInput,
  outboxPath: string | undefined,
  transport: "file" | "outbox" = "file"
): Promise<AgentReleaseScorecardAlertSendResult> {
  if (outboxPath === undefined || !outboxPath.trim()) {
    return {
      ok: false,
      skipped: true,
      transport,
      error: `${input.delivery.sinkKind} sink requires a file target.`
    };
  }
  const entry = alertOutboxEntry(input);
  await mkdir(path.dirname(outboxPath), { recursive: true });
  await appendJsonl(outboxPath, entry, { mode: 0o600 });
  return {
    ok: true,
    transport,
    target: outboxPath,
    request: cleanObject({ outboxPath, bytes: JSON.stringify(entry).length }),
    response: { ok: true }
  };
}

async function defaultAlertHttpPost(
  request:
    | AgentReleaseScorecardAlertHttpRequest
    | AgentReleaseDeploymentDriftAlertHttpRequest
    | AppProofBundleDriftAlertHttpRequest
    | A2AAgentCardTrustProviderRotationAlertHttpRequest,
  timeoutMs = 10_000
): Promise<
  | AgentReleaseScorecardAlertHttpResponse
  | AgentReleaseDeploymentDriftAlertHttpResponse
  | AppProofBundleDriftAlertHttpResponse
  | A2AAgentCardTrustProviderRotationAlertHttpResponse
> {
  return postAlertHttpJson(request, timeoutMs);
}

function alertDispatchRecord(
  plan: AgentReleaseScorecardAlertDeliveryPlan,
  delivery: AgentReleaseScorecardAlertDelivery,
  attemptedAt: string,
  send: AgentReleaseScorecardAlertSendResult,
  durationMs?: number
): AgentReleaseScorecardAlertDispatchRecord {
  const status: AgentReleaseScorecardAlertDispatchStatus = send.transport === "dry_run"
    ? "dry_run"
    : send.skipped === true
      ? "skipped"
      : send.ok
        ? "delivered"
        : "failed";
  const id = `scorecard_alert_attempt_${stableFingerprint(cleanObject({
    planId: plan.id,
    deliveryId: delivery.id,
    sinkId: delivery.sinkId,
    attemptedAt,
    status
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    planId: plan.id,
    deliveryId: delivery.id,
    alertId: delivery.alertId,
    releaseId: delivery.releaseId,
    baselineReleaseId: delivery.baselineReleaseId,
    sinkId: delivery.sinkId,
    sinkKind: delivery.sinkKind,
    target: storedAlertDispatchTarget(delivery.sinkKind, send.transport, send.target ?? delivery.target),
    severity: delivery.severity,
    dedupeKey: delivery.dedupeKey,
    status,
    attemptedAt,
    durationMs,
    transport: send.transport,
    request: storedAlertDispatchRequest(send.request),
    response: send.response,
    error: send.error,
    metadata: send.metadata
  }) as unknown as AgentReleaseScorecardAlertDispatchRecord;
}

function alertHttpRequest(input: AgentReleaseScorecardAlertSendInput, target: string): AgentReleaseScorecardAlertHttpRequest {
  return {
    url: target,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-omega-alert-dedupe-key": input.delivery.dedupeKey,
      "x-omega-alert-severity": input.delivery.severity,
      ...metadataHeaders(input.sink.metadata)
    },
    body: alertHttpBody(input),
    dedupeKey: input.delivery.dedupeKey,
    sinkKind: input.delivery.sinkKind
  };
}

function alertHttpBody(input: AgentReleaseScorecardAlertSendInput): JsonValue {
  const base = alertOutboxEntry(input);
  if (input.delivery.sinkKind === "team_chat") {
    return {
      text: `${input.delivery.severity.toUpperCase()} ${input.delivery.title}`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*${input.delivery.severity.toUpperCase()}* ${input.delivery.title}\n${input.delivery.message}`
          }
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Release ${input.delivery.releaseId} | Dedupe ${input.delivery.dedupeKey}`
            }
          ]
        }
      ],
      metadata: {
        event_type: "omega_release_scorecard_alert",
        event_payload: base
      }
    };
  }
  if (input.delivery.sinkKind === "ticket") {
    return {
      title: input.delivery.title,
      description: input.delivery.message,
      severity: input.delivery.severity,
      labels: ["omega", "release-alert", input.delivery.alertKind],
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  if (input.delivery.sinkKind === "email") {
    return {
      to: input.delivery.target ?? input.sink.target ?? "",
      subject: input.delivery.title,
      text: input.delivery.message,
      severity: input.delivery.severity,
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  return base;
}

function alertOutboxEntry(input: AgentReleaseScorecardAlertSendInput): JsonObject {
  return cleanObject({
    kind: "omega.release_scorecard_alert",
    planId: input.plan.id,
    planFingerprint: input.plan.fingerprint,
    sinkId: input.sink.id,
    sinkKind: input.sink.kind,
    ...storedAlertOutboxDestination(input.sink.kind, input.delivery.target ?? input.sink.target),
    deliveryId: input.delivery.id,
    alertId: input.delivery.alertId,
    alertKind: input.delivery.alertKind,
    severity: input.delivery.severity,
    releaseId: input.delivery.releaseId,
    baselineReleaseId: input.delivery.baselineReleaseId,
    agentId: input.delivery.agentId,
    environment: input.delivery.environment,
    title: input.delivery.title,
    message: input.delivery.message,
    dedupeKey: input.delivery.dedupeKey,
    cadence: input.delivery.cadence,
    createdAt: input.delivery.createdAt,
    metadata: input.delivery.metadata
  });
}

async function sendDeploymentDriftAlertDelivery(
  input: AgentReleaseDeploymentDriftAlertSendInput,
  options: AgentReleaseDeploymentDriftAlertDispatcherOptions
): Promise<AgentReleaseDeploymentDriftAlertSendResult> {
  const customSender = options.senders?.[input.delivery.sinkKind];
  if (customSender !== undefined) {
    return customSender(input);
  }
  switch (input.delivery.sinkKind) {
    case "console":
      await options.consoleWriter?.(input.delivery);
      return {
        ok: true,
        transport: "console",
        target: input.delivery.target,
        metadata: { sinkId: input.sink.id }
      };
    case "file":
      return writeDeploymentDriftAlertOutbox(input, input.delivery.target ?? input.sink.target);
    case "webhook":
    case "team_chat":
    case "email":
    case "ticket":
    case "custom":
      return sendDeploymentDriftHttpOrOutboxAlert(input, options);
  }
}

async function sendDeploymentDriftHttpOrOutboxAlert(
  input: AgentReleaseDeploymentDriftAlertSendInput,
  options: AgentReleaseDeploymentDriftAlertDispatcherOptions
): Promise<AgentReleaseDeploymentDriftAlertSendResult> {
  const target = input.delivery.target ?? input.sink.target;
  if (target !== undefined && /^https?:\/\//.test(target)) {
    const request = deploymentDriftAlertHttpRequest(input, target);
    try {
      const response = options.httpPost !== undefined
        ? await options.httpPost(request)
        : await defaultAlertHttpPost(request, options.timeoutMs);
      return {
        ok: response.ok,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        response: cleanObject({
          ok: response.ok,
          status: response.status,
          body: response.body,
          headers: response.headers
        }),
        ...(response.ok ? {} : { error: alertSendFailureText(alertSendFailure(undefined, response)) })
      };
    } catch (error) {
      return {
        ok: false,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        error: alertSendFailureText(alertSendFailure(error))
      };
    }
  }
  const outboxPath = metadataString(input.sink.metadata, "outboxPath");
  if (outboxPath !== undefined) {
    return writeDeploymentDriftAlertOutbox(input, outboxPath, "outbox");
  }
  return {
    ok: false,
    skipped: true,
    transport: "custom",
    target,
    error: `${input.delivery.sinkKind} sink requires an http(s) target, metadata.outboxPath, or a custom sender.`
  };
}

async function writeDeploymentDriftAlertOutbox(
  input: AgentReleaseDeploymentDriftAlertSendInput,
  outboxPath: string | undefined,
  transport: "file" | "outbox" = "file"
): Promise<AgentReleaseDeploymentDriftAlertSendResult> {
  if (outboxPath === undefined || !outboxPath.trim()) {
    return {
      ok: false,
      skipped: true,
      transport,
      error: `${input.delivery.sinkKind} sink requires a file target.`
    };
  }
  const entry = deploymentDriftAlertOutboxEntry(input);
  await mkdir(path.dirname(outboxPath), { recursive: true });
  await appendJsonl(outboxPath, entry, { mode: 0o600 });
  return {
    ok: true,
    transport,
    target: outboxPath,
    request: cleanObject({ outboxPath, bytes: JSON.stringify(entry).length }),
    response: { ok: true }
  };
}

function deploymentDriftAlertDispatchRecord(
  plan: AgentReleaseDeploymentDriftAlertDeliveryPlan,
  delivery: AgentReleaseDeploymentDriftAlertDelivery,
  attemptedAt: string,
  send: AgentReleaseDeploymentDriftAlertSendResult,
  durationMs?: number
): AgentReleaseDeploymentDriftAlertDispatchRecord {
  const status: AgentReleaseDeploymentDriftAlertDispatchStatus = send.transport === "dry_run"
    ? "dry_run"
    : send.skipped === true
      ? "skipped"
      : send.ok
        ? "delivered"
        : "failed";
  const id = `deployment_drift_alert_attempt_${stableFingerprint(cleanObject({
    planId: plan.id,
    deliveryId: delivery.id,
    sinkId: delivery.sinkId,
    attemptedAt,
    status
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    planId: plan.id,
    deliveryId: delivery.id,
    alertId: delivery.alertId,
    releaseId: delivery.releaseId,
    reportId: delivery.reportId,
    targetId: delivery.targetId,
    sinkId: delivery.sinkId,
    sinkKind: delivery.sinkKind,
    target: storedAlertDispatchTarget(delivery.sinkKind, send.transport, send.target ?? delivery.target),
    severity: delivery.severity,
    dedupeKey: delivery.dedupeKey,
    status,
    attemptedAt,
    durationMs,
    transport: send.transport,
    request: storedAlertDispatchRequest(send.request),
    response: send.response,
    error: send.error,
    metadata: send.metadata
  }) as unknown as AgentReleaseDeploymentDriftAlertDispatchRecord;
}

function deploymentDriftAlertHttpRequest(
  input: AgentReleaseDeploymentDriftAlertSendInput,
  target: string
): AgentReleaseDeploymentDriftAlertHttpRequest {
  return {
    url: target,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-omega-alert-dedupe-key": input.delivery.dedupeKey,
      "x-omega-alert-severity": input.delivery.severity,
      ...metadataHeaders(input.sink.metadata)
    },
    body: deploymentDriftAlertHttpBody(input),
    dedupeKey: input.delivery.dedupeKey,
    sinkKind: input.delivery.sinkKind
  };
}

function deploymentDriftAlertHttpBody(input: AgentReleaseDeploymentDriftAlertSendInput): JsonValue {
  const base = deploymentDriftAlertOutboxEntry(input);
  if (input.delivery.sinkKind === "team_chat") {
    return {
      text: `${input.delivery.severity.toUpperCase()} ${input.delivery.title}`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*${input.delivery.severity.toUpperCase()}* ${input.delivery.title}\n${input.delivery.message}`
          }
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Release ${input.delivery.releaseId} | Report ${input.delivery.reportId} | Dedupe ${input.delivery.dedupeKey}`
            }
          ]
        }
      ],
      metadata: {
        event_type: "omega_release_deployment_drift_alert",
        event_payload: base
      }
    };
  }
  if (input.delivery.sinkKind === "ticket") {
    return {
      title: input.delivery.title,
      description: input.delivery.message,
      severity: input.delivery.severity,
      labels: ["omega", "deployment-drift-alert", input.delivery.alertKind],
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  if (input.delivery.sinkKind === "email") {
    return {
      to: input.delivery.target ?? input.sink.target ?? "",
      subject: input.delivery.title,
      text: input.delivery.message,
      severity: input.delivery.severity,
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  return base;
}

function deploymentDriftAlertOutboxEntry(input: AgentReleaseDeploymentDriftAlertSendInput): JsonObject {
  return cleanObject({
    kind: "omega.release_deployment_drift_alert",
    planId: input.plan.id,
    planFingerprint: input.plan.fingerprint,
    sinkId: input.sink.id,
    sinkKind: input.sink.kind,
    ...storedAlertOutboxDestination(input.sink.kind, input.delivery.target ?? input.sink.target),
    deliveryId: input.delivery.id,
    alertId: input.delivery.alertId,
    alertKind: input.delivery.alertKind,
    severity: input.delivery.severity,
    releaseId: input.delivery.releaseId,
    reportId: input.delivery.reportId,
    targetId: input.delivery.targetId,
    agentId: input.delivery.agentId,
    environment: input.delivery.environment,
    title: input.delivery.title,
    message: input.delivery.message,
    dedupeKey: input.delivery.dedupeKey,
    cadence: input.delivery.cadence,
    createdAt: input.delivery.createdAt,
    metadata: input.delivery.metadata
  });
}

async function sendAppProofDriftAlertDelivery(
  input: AppProofBundleDriftAlertSendInput,
  options: AppProofBundleDriftAlertDispatcherOptions
): Promise<AppProofBundleDriftAlertSendResult> {
  const customSender = options.senders?.[input.delivery.sinkKind];
  if (customSender !== undefined) {
    return customSender(input);
  }
  switch (input.delivery.sinkKind) {
    case "console":
      await options.consoleWriter?.(input.delivery);
      return {
        ok: true,
        transport: "console",
        target: input.delivery.target,
        metadata: { sinkId: input.sink.id }
      };
    case "file":
      return writeAppProofDriftAlertOutbox(input, input.delivery.target ?? input.sink.target);
    case "webhook":
    case "team_chat":
    case "email":
    case "ticket":
    case "custom":
      return sendAppProofDriftHttpOrOutboxAlert(input, options);
  }
}

async function sendAppProofDriftHttpOrOutboxAlert(
  input: AppProofBundleDriftAlertSendInput,
  options: AppProofBundleDriftAlertDispatcherOptions
): Promise<AppProofBundleDriftAlertSendResult> {
  const target = input.delivery.target ?? input.sink.target;
  if (target !== undefined && /^https?:\/\//.test(target)) {
    const request = appProofDriftAlertHttpRequest(input, target);
    try {
      const response = options.httpPost !== undefined
        ? await options.httpPost(request)
        : await defaultAlertHttpPost(request, options.timeoutMs);
      return {
        ok: response.ok,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        response: cleanObject({
          ok: response.ok,
          status: response.status,
          body: response.body,
          headers: response.headers
        }),
        ...(response.ok ? {} : { error: alertSendFailureText(alertSendFailure(undefined, response)) })
      };
    } catch (error) {
      return {
        ok: false,
        transport: "http",
        target,
        request: summarizeHttpRequest(request),
        error: alertSendFailureText(alertSendFailure(error))
      };
    }
  }
  const outboxPath = metadataString(input.sink.metadata, "outboxPath");
  if (outboxPath !== undefined) {
    return writeAppProofDriftAlertOutbox(input, outboxPath, "outbox");
  }
  return {
    ok: false,
    skipped: true,
    transport: "custom",
    target,
    error: `${input.delivery.sinkKind} sink requires an http(s) target, metadata.outboxPath, or a custom sender.`
  };
}

async function writeAppProofDriftAlertOutbox(
  input: AppProofBundleDriftAlertSendInput,
  outboxPath: string | undefined,
  transport: "file" | "outbox" = "file"
): Promise<AppProofBundleDriftAlertSendResult> {
  if (outboxPath === undefined || !outboxPath.trim()) {
    return {
      ok: false,
      skipped: true,
      transport,
      error: `${input.delivery.sinkKind} sink requires a file target.`
    };
  }
  const entry = appProofDriftAlertOutboxEntry(input);
  await mkdir(path.dirname(outboxPath), { recursive: true });
  await appendJsonl(outboxPath, entry, { mode: 0o600 });
  return {
    ok: true,
    transport,
    target: outboxPath,
    request: cleanObject({ outboxPath, bytes: JSON.stringify(entry).length }),
    response: { ok: true }
  };
}

function appProofDriftAlertDispatchRecord(
  plan: AppProofBundleDriftAlertDeliveryPlan,
  delivery: AppProofBundleDriftAlertDelivery,
  attemptedAt: string,
  send: AppProofBundleDriftAlertSendResult,
  durationMs?: number
): AppProofBundleDriftAlertDispatchRecord {
  const status: AppProofBundleDriftAlertDispatchStatus = send.transport === "dry_run"
    ? "dry_run"
    : send.skipped === true
      ? "skipped"
      : send.ok
        ? "delivered"
        : "failed";
  const id = `appproof_alert_attempt_${stableFingerprint(cleanObject({
    planId: plan.id,
    deliveryId: delivery.id,
    sinkId: delivery.sinkId,
    attemptedAt,
    status
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    planId: plan.id,
    deliveryId: delivery.id,
    alertId: delivery.alertId,
    bundleId: delivery.bundleId,
    proofId: delivery.proofId,
    baselineRecordId: delivery.baselineRecordId,
    candidateRecordId: delivery.candidateRecordId,
    agentId: delivery.agentId,
    workflowId: delivery.workflowId,
    releaseId: delivery.releaseId,
    sinkId: delivery.sinkId,
    sinkKind: delivery.sinkKind,
    target: storedAlertDispatchTarget(delivery.sinkKind, send.transport, send.target ?? delivery.target),
    severity: delivery.severity,
    dedupeKey: delivery.dedupeKey,
    status,
    attemptedAt,
    durationMs,
    transport: send.transport,
    request: storedAlertDispatchRequest(send.request),
    response: send.response,
    error: send.error,
    metadata: send.metadata
  }) as unknown as AppProofBundleDriftAlertDispatchRecord;
}

function appProofDriftAlertHttpRequest(input: AppProofBundleDriftAlertSendInput, target: string): AppProofBundleDriftAlertHttpRequest {
  return {
    url: target,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-omega-alert-dedupe-key": input.delivery.dedupeKey,
      "x-omega-alert-severity": input.delivery.severity,
      ...metadataHeaders(input.sink.metadata)
    },
    body: appProofDriftAlertHttpBody(input),
    dedupeKey: input.delivery.dedupeKey,
    sinkKind: input.delivery.sinkKind
  };
}

function appProofDriftAlertHttpBody(input: AppProofBundleDriftAlertSendInput): JsonValue {
  const base = appProofDriftAlertOutboxEntry(input);
  if (input.delivery.sinkKind === "team_chat") {
    return {
      text: `${input.delivery.severity.toUpperCase()} ${input.delivery.title}`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*${input.delivery.severity.toUpperCase()}* ${input.delivery.title}\n${input.delivery.message}`
          }
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Bundle ${input.delivery.bundleId} | Candidate ${input.delivery.candidateRecordId} | Dedupe ${input.delivery.dedupeKey}`
            }
          ]
        }
      ],
      metadata: {
        event_type: "omega_app_proof_drift_alert",
        event_payload: base
      }
    };
  }
  if (input.delivery.sinkKind === "ticket") {
    return {
      title: input.delivery.title,
      description: input.delivery.message,
      severity: input.delivery.severity,
      labels: ["omega", "app-proof-drift-alert", input.delivery.alertKind],
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  if (input.delivery.sinkKind === "email") {
    return {
      to: input.delivery.target ?? input.sink.target ?? "",
      subject: input.delivery.title,
      text: input.delivery.message,
      severity: input.delivery.severity,
      dedupeKey: input.delivery.dedupeKey,
      alert: base
    };
  }
  return base;
}

function appProofDriftAlertOutboxEntry(input: AppProofBundleDriftAlertSendInput): JsonObject {
  return cleanObject({
    kind: "omega.app_proof_drift_alert",
    planId: input.plan.id,
    planFingerprint: input.plan.fingerprint,
    sinkId: input.sink.id,
    sinkKind: input.sink.kind,
    ...storedAlertOutboxDestination(input.sink.kind, input.delivery.target ?? input.sink.target),
    deliveryId: input.delivery.id,
    alertId: input.delivery.alertId,
    alertKind: input.delivery.alertKind,
    severity: input.delivery.severity,
    bundleId: input.delivery.bundleId,
    proofId: input.delivery.proofId,
    baselineRecordId: input.delivery.baselineRecordId,
    candidateRecordId: input.delivery.candidateRecordId,
    agentId: input.delivery.agentId,
    workflowId: input.delivery.workflowId,
    releaseId: input.delivery.releaseId,
    title: input.delivery.title,
    message: input.delivery.message,
    dedupeKey: input.delivery.dedupeKey,
    cadence: input.delivery.cadence,
    createdAt: input.delivery.createdAt,
    metadata: input.delivery.metadata
  });
}

function summarizeAlertDispatchRecords(records: readonly AgentReleaseScorecardAlertDispatchRecord[], dryRun: boolean): JsonObject {
  return cleanObject({
    attempts: records.length,
    delivered: records.filter((record) => record.status === "delivered").length,
    failed: records.filter((record) => record.status === "failed").length,
    skipped: records.filter((record) => record.status === "skipped").length,
    dryRun: records.filter((record) => record.status === "dry_run").length,
    critical: records.filter((record) => record.severity === "critical").length,
    warnings: records.filter((record) => record.severity === "warning").length,
    sinks: uniqueStrings(records.map((record) => record.sinkId)).length,
    dryRunMode: dryRun
  });
}

function summarizeDeploymentDriftAlertDispatchRecords(
  records: readonly AgentReleaseDeploymentDriftAlertDispatchRecord[],
  dryRun: boolean
): JsonObject {
  return cleanObject({
    attempts: records.length,
    delivered: records.filter((record) => record.status === "delivered").length,
    failed: records.filter((record) => record.status === "failed").length,
    skipped: records.filter((record) => record.status === "skipped").length,
    dryRun: records.filter((record) => record.status === "dry_run").length,
    critical: records.filter((record) => record.severity === "critical").length,
    warnings: records.filter((record) => record.severity === "warning").length,
    releases: uniqueStrings(records.map((record) => record.releaseId)).length,
    reports: uniqueStrings(records.map((record) => record.reportId)).length,
    sinks: uniqueStrings(records.map((record) => record.sinkId)).length,
    dryRunMode: dryRun
  });
}

function summarizeAppProofDriftAlertDispatchRecords(
  records: readonly AppProofBundleDriftAlertDispatchRecord[],
  dryRun: boolean
): JsonObject {
  return cleanObject({
    attempts: records.length,
    delivered: records.filter((record) => record.status === "delivered").length,
    failed: records.filter((record) => record.status === "failed").length,
    skipped: records.filter((record) => record.status === "skipped").length,
    dryRun: records.filter((record) => record.status === "dry_run").length,
    critical: records.filter((record) => record.severity === "critical").length,
    warnings: records.filter((record) => record.severity === "warning").length,
    bundles: uniqueStrings(records.map((record) => record.bundleId)).length,
    candidates: uniqueStrings(records.map((record) => record.candidateRecordId)).length,
    sinks: uniqueStrings(records.map((record) => record.sinkId)).length,
    dryRunMode: dryRun
  });
}

function summarizeA2ATrustRotationAlertDispatchRecords(
  records: readonly A2AAgentCardTrustProviderRotationAlertDispatchRecord[],
  dryRun: boolean
): JsonObject {
  return cleanObject({
    attempts: records.length,
    delivered: records.filter((record) => record.status === "delivered").length,
    failed: records.filter((record) => record.status === "failed").length,
    skipped: records.filter((record) => record.status === "skipped").length,
    dryRun: records.filter((record) => record.status === "dry_run").length,
    critical: records.filter((record) => record.severity === "critical").length,
    warnings: records.filter((record) => record.severity === "warning").length,
    peers: uniqueStrings(records.map((record) => record.peerId)).length,
    releases: uniqueStrings(records.map((record) => record.releaseId)).length,
    sinks: uniqueStrings(records.map((record) => record.sinkId)).length,
    dryRunMode: dryRun
  });
}

function filterAlertDispatches(
  dispatches: readonly AgentReleaseScorecardAlertDispatchResult[],
  filter: AgentReleaseScorecardAlertDispatchFilter
): AgentReleaseScorecardAlertDispatchResult[] {
  const filtered = dispatches.filter((dispatch) => {
    if (filter.planId !== undefined && dispatch.planId !== filter.planId) {
      return false;
    }
    if (filter.deliveryId !== undefined && !dispatch.records.some((record) => record.deliveryId === filter.deliveryId)) {
      return false;
    }
    if (filter.sinkId !== undefined && !dispatch.records.some((record) => record.sinkId === filter.sinkId)) {
      return false;
    }
    if (filter.status !== undefined && !dispatch.records.some((record) => record.status === filter.status)) {
      return false;
    }
    return true;
  }).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
  return filter.limit === undefined || filter.limit <= 0 ? filtered : filtered.slice(-filter.limit);
}

function filterDeploymentDriftAlertDispatches(
  dispatches: readonly AgentReleaseDeploymentDriftAlertDispatchResult[],
  filter: AgentReleaseDeploymentDriftAlertDispatchFilter
): AgentReleaseDeploymentDriftAlertDispatchResult[] {
  const filtered = dispatches.filter((dispatch) => {
    if (filter.planId !== undefined && dispatch.planId !== filter.planId) {
      return false;
    }
    if (filter.deliveryId !== undefined && !dispatch.records.some((record) => record.deliveryId === filter.deliveryId)) {
      return false;
    }
    if (filter.sinkId !== undefined && !dispatch.records.some((record) => record.sinkId === filter.sinkId)) {
      return false;
    }
    if (filter.status !== undefined && !dispatch.records.some((record) => record.status === filter.status)) {
      return false;
    }
    return true;
  }).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
  return filter.limit === undefined || filter.limit <= 0 ? filtered : filtered.slice(-filter.limit);
}

function filterAppProofDriftAlertDispatches(
  dispatches: readonly AppProofBundleDriftAlertDispatchResult[],
  filter: AppProofBundleDriftAlertDispatchFilter
): AppProofBundleDriftAlertDispatchResult[] {
  const filtered = dispatches.filter((dispatch) => {
    if (filter.planId !== undefined && dispatch.planId !== filter.planId) {
      return false;
    }
    if (filter.deliveryId !== undefined && !dispatch.records.some((record) => record.deliveryId === filter.deliveryId)) {
      return false;
    }
    if (filter.sinkId !== undefined && !dispatch.records.some((record) => record.sinkId === filter.sinkId)) {
      return false;
    }
    if (filter.status !== undefined && !dispatch.records.some((record) => record.status === filter.status)) {
      return false;
    }
    return true;
  }).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
  return filter.limit === undefined || filter.limit <= 0 ? filtered : filtered.slice(-filter.limit);
}

function filterA2ATrustRotationAlertDispatches(
  dispatches: readonly A2AAgentCardTrustProviderRotationAlertDispatchResult[],
  filter: A2AAgentCardTrustProviderRotationAlertDispatchFilter
): A2AAgentCardTrustProviderRotationAlertDispatchResult[] {
  const filtered = dispatches.filter((dispatch) => {
    if (filter.planId !== undefined && dispatch.planId !== filter.planId) {
      return false;
    }
    return !hasA2ATrustRotationRecordFilter(filter) ||
      dispatch.records.some((record) => a2aTrustRotationRecordMatchesFilter(record, filter));
  }).sort((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
  return filter.limit === undefined || filter.limit <= 0 ? filtered : filtered.slice(-filter.limit);
}

function hasA2ATrustRotationRecordFilter(filter: A2AAgentCardTrustProviderRotationAlertDispatchFilter): boolean {
  return filter.deliveryId !== undefined ||
    filter.sinkId !== undefined ||
    filter.peerId !== undefined ||
    filter.releaseId !== undefined ||
    filter.agentId !== undefined ||
    filter.environment !== undefined ||
    filter.alertCode !== undefined ||
    filter.severity !== undefined ||
    filter.status !== undefined;
}

function a2aTrustRotationRecordMatchesFilter(
  record: A2AAgentCardTrustProviderRotationAlertDispatchRecord,
  filter: A2AAgentCardTrustProviderRotationAlertDispatchFilter
): boolean {
  if (filter.deliveryId !== undefined && record.deliveryId !== filter.deliveryId) {
    return false;
  }
  if (filter.sinkId !== undefined && record.sinkId !== filter.sinkId) {
    return false;
  }
  if (filter.peerId !== undefined && record.peerId !== filter.peerId) {
    return false;
  }
  if (filter.releaseId !== undefined && record.releaseId !== filter.releaseId) {
    return false;
  }
  if (filter.agentId !== undefined && record.agentId !== filter.agentId) {
    return false;
  }
  if (filter.environment !== undefined && record.environment !== filter.environment) {
    return false;
  }
  if (filter.alertCode !== undefined && record.alertCode !== filter.alertCode) {
    return false;
  }
  if (filter.severity !== undefined && record.severity !== filter.severity) {
    return false;
  }
  if (filter.status !== undefined && record.status !== filter.status) {
    return false;
  }
  return true;
}

function summarizeHttpRequest(
  request:
    | AgentReleaseScorecardAlertHttpRequest
    | AgentReleaseDeploymentDriftAlertHttpRequest
    | AppProofBundleDriftAlertHttpRequest
    | A2AAgentCardTrustProviderRotationAlertHttpRequest
): JsonObject {
  return cleanObject({
    url: request.url,
    method: request.method,
    headers: redactHttpHeaders(request.headers),
    dedupeKey: request.dedupeKey,
    sinkKind: request.sinkKind
  });
}

function redactHttpHeaders(headers: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [
    key,
    isSensitiveHeaderName(key) ? "[redacted]" : value
  ])) as JsonObject;
}

function isSensitiveHeaderName(name: string): boolean {
  const normalized = name.toLowerCase();
  return normalized === "authorization" ||
    normalized === "proxy-authorization" ||
    normalized.includes("api-key") ||
    normalized.includes("token") ||
    normalized.includes("secret") ||
    normalized.includes("credential");
}

function metadataHeaders(metadata: JsonObject | undefined): JsonObject {
  const headers = metadata?.headers;
  if (!isJsonObject(headers)) {
    return {};
  }
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => typeof value === "string")) as JsonObject;
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberFromJson(object: JsonObject, key: string): number {
  const value = object[key];
  return typeof value === "number" ? value : 0;
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  return Array.from(new Set(values.filter((value): value is string => value !== undefined && value.trim() !== "")));
}

function isAlertDispatchResult(value: unknown): value is AgentReleaseScorecardAlertDispatchResult {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.planId === "string" &&
    typeof value.planFingerprint === "string" &&
    typeof value.dispatchedAt === "string" &&
    typeof value.dryRun === "boolean" &&
    typeof value.fingerprint === "string" &&
    Array.isArray(value.records) &&
    isJsonObject(value.summary)
  );
}

function isDeploymentDriftAlertDispatchResult(value: unknown): value is AgentReleaseDeploymentDriftAlertDispatchResult {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.planId === "string" &&
    typeof value.planFingerprint === "string" &&
    typeof value.dispatchedAt === "string" &&
    typeof value.dryRun === "boolean" &&
    typeof value.fingerprint === "string" &&
    Array.isArray(value.records) &&
    isJsonObject(value.summary)
  );
}

function isAppProofDriftAlertDispatchResult(value: unknown): value is AppProofBundleDriftAlertDispatchResult {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.planId === "string" &&
    typeof value.planFingerprint === "string" &&
    typeof value.dispatchedAt === "string" &&
    typeof value.dryRun === "boolean" &&
    typeof value.fingerprint === "string" &&
    Array.isArray(value.records) &&
    isJsonObject(value.summary)
  );
}

function isA2ATrustRotationAlertDispatchResult(value: unknown): value is A2AAgentCardTrustProviderRotationAlertDispatchResult {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.planId === "string" &&
    typeof value.planFingerprint === "string" &&
    typeof value.dispatchedAt === "string" &&
    typeof value.dryRun === "boolean" &&
    typeof value.fingerprint === "string" &&
    Array.isArray(value.records) &&
    isJsonObject(value.summary)
  );
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { appendJsonl } from "./harness-os/runtime/jsonl-append-async.js";
import { ownField } from "./own-fields.js";
/**
 * The destination a stored dispatch record keeps: a local file or outbox path as written, and any other target
 * reduced to its scheme and host by `alertDestinationOrigin`, so a hook path token or query stays out of the
 * record and its alert history. The send itself uses the full configured URL.
 */
function storedAlertDispatchTarget(sinkKind: string, transport: string, target: string | undefined): string | undefined {
  if (target === undefined || transport === "file" || transport === "outbox" || sinkKind === "file") return target;
  return alertDestinationOrigin(target);
}

/** The summarized request a stored dispatch record keeps, with any `url` reduced to its scheme and host. */
function storedAlertDispatchRequest(request: JsonObject | undefined): JsonObject | undefined {
  const url = request === undefined ? undefined : ownField(request, "url");
  if (typeof url !== "string") return request;
  return { ...request, url: alertDestinationOrigin(url) };
}

/**
 * The destination an outbox entry keeps: a `file` sink's local path as `target`, and for any other sink
 * `destination` set to the scheme and host of the target, so a hook path token or query stays out of the
 * outbox file and the alert body. A replay resolves the full URL from the sink's configuration by sink id.
 */
function storedAlertOutboxDestination(sinkKind: string, target: string | undefined): JsonObject {
  if (target === undefined) return {};
  return sinkKind === "file" ? { target } : { destination: alertDestinationOrigin(target) };
}

/**
 * Read the release scorecard alert entries appended to an outbox file, one JSON object per line. An entry an
 * older version wrote with the full hook URL in `target` reads back with `destination` holding the scheme and
 * host only. A missing file reads as no entries, and a line that does not parse is skipped.
 */
export async function readAgentReleaseScorecardAlertOutbox(filePath: string): Promise<JsonObject[]> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
  const entries: JsonObject[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isJsonObject(parsed)) entries.push(storedAlertSinkDestination(parsed));
  }
  return entries;
}

/**
 * Send a release scorecard alert outbox entry again. The sink and its full URL come from `options.sinks`, the
 * configured sinks, by the entry's sink id, and any URL the entry holds is ignored; a sink that is not
 * configured gives a `skipped` record with the sink-not-found error and no send. Without `dryRun` the entry is
 * sent. Returns the dispatch result, recorded in `options.store` when one is given.
 */
export async function replayAgentReleaseScorecardAlertOutboxEntry(
  entry: JsonObject,
  options: AgentReleaseScorecardAlertDispatcherOptions & { readonly sinks: readonly AgentReleaseScorecardAlertSink[] }
): Promise<AgentReleaseScorecardAlertDispatchResult> {
  const delivery = cleanObject({
    id: entry["deliveryId"],
    sinkId: entry["sinkId"],
    sinkKind: entry["sinkKind"],
    alertId: entry["alertId"],
    alertKind: entry["alertKind"],
    severity: entry["severity"],
    releaseId: entry["releaseId"],
    baselineReleaseId: entry["baselineReleaseId"],
    agentId: ownField(entry, "agentId"),
    environment: entry["environment"],
    title: entry["title"],
    message: entry["message"],
    dedupeKey: entry["dedupeKey"],
    cadence: entry["cadence"],
    createdAt: entry["createdAt"],
    metadata: entry["metadata"]
  }) as unknown as AgentReleaseScorecardAlertDelivery;
  const plan = cleanObject({
    id: entry["planId"],
    generatedAt: entry["createdAt"],
    fingerprint: entry["planFingerprint"],
    historyId: "outbox",
    cadence: entry["cadence"],
    sinks: [],
    deliveries: [delivery as unknown as JsonObject],
    suppressions: [],
    summary: { source: "outbox" }
  }) as unknown as AgentReleaseScorecardAlertDeliveryPlan;
  return dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, { ...options, dryRun: ownField(options, "dryRun") ?? false });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
