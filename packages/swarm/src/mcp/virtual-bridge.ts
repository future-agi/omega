/**
 * Bidirectional Virtual MCP Connector Router Bridge.
 * Connects swarm workers to Omega's 400+ connector / MCP toolsets with deferred schema
 * discovery, least-privilege tool allowlists, Code-Mode batch execution, and virtual
 * output filtering so worker context stays compact at scale.
 */

export interface VirtualConnectorToolSpec {
  readonly connector: string;
  readonly name: string;
  readonly description: string;
  readonly readOnly?: boolean;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
    context: VirtualConnectorCallContext,
  ) => Promise<unknown> | unknown;
}

export interface VirtualConnectorCallContext {
  readonly swarmId: string;
  readonly workerId: string;
  readonly allowedTools?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface VirtualConnectorSummary {
  readonly connector: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly description: string;
  readonly readOnly: boolean;
}

export interface VirtualConnectorBatchCall {
  readonly qualifiedName: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface VirtualConnectorCallReceipt {
  readonly qualifiedName: string;
  readonly ok: boolean;
  readonly rawBytes: number;
  readonly filteredBytes: number;
  readonly reductionRatio: number;
  readonly output: unknown;
  readonly error?: string;
}

export interface VirtualConnectorBatchResult {
  readonly receipts: readonly VirtualConnectorCallReceipt[];
  readonly totalRawBytes: number;
  readonly totalFilteredBytes: number;
  readonly aggregateReductionRatio: number;
}

function ownField<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

const DEFAULT_MAX_OUTPUT_CHARS = 1200;

/** Compress verbose tool output (large logs, arrays, or strings) while preserving signal lines. */
export function filterVirtualToolOutput(
  raw: unknown,
  maxChars: number = DEFAULT_MAX_OUTPUT_CHARS,
): { readonly filtered: unknown; readonly rawBytes: number; readonly filteredBytes: number } {
  const serialized = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
  const rawBytes = Buffer.byteLength(serialized, "utf8");

  if (serialized.length <= maxChars) {
    return { filtered: raw, rawBytes, filteredBytes: rawBytes };
  }

  if (typeof raw === "string") {
    const lines = raw.split(/\r?\n/);
    const signalLines = lines.filter((line) => {
      const lower = line.toLowerCase();
      return (
        lower.includes("error") ||
        lower.includes("fail") ||
        lower.includes("warn") ||
        lower.includes("pass") ||
        lower.includes("summary")
      );
    });
    const selected =
      signalLines.length > 0
        ? signalLines.slice(0, 12)
        : [
            ...lines.slice(0, 6),
            `... (${Math.max(0, lines.length - 10)} lines omitted) ...`,
            ...lines.slice(-4),
          ];
    const compact = selected.join("\n").slice(0, maxChars);
    return {
      filtered: compact,
      rawBytes,
      filteredBytes: Buffer.byteLength(compact, "utf8"),
    };
  }

  if (Array.isArray(raw)) {
    const sampleCount = Math.min(raw.length, 5);
    const filtered = {
      truncated: true,
      totalItems: raw.length,
      sample: raw.slice(0, sampleCount),
    };
    const filteredBytes = Buffer.byteLength(JSON.stringify(filtered), "utf8");
    return { filtered, rawBytes, filteredBytes };
  }

  const head = serialized.slice(0, Math.max(64, maxChars - 32));
  const compact = `${head}...[truncated ${rawBytes} bytes]`;
  return {
    filtered: compact,
    rawBytes,
    filteredBytes: Buffer.byteLength(compact, "utf8"),
  };
}

/**
 * Structural adapter over Omega's Virtual MCP router or any external MCP connector catalog.
 * Workers discover tools lazily via `searchTools()` and execute batched calls with
 * automatic output filtering and least-privilege allowlist enforcement.
 */
export class VirtualConnectorBridge {
  private readonly tools = new Map<string, VirtualConnectorToolSpec>();

  registerTool(spec: VirtualConnectorToolSpec): string {
    const qualifiedName = `${spec.connector}.${spec.name}`;
    this.tools.set(qualifiedName, spec);
    return qualifiedName;
  }

  registerMany(specs: readonly VirtualConnectorToolSpec[]): readonly string[] {
    return specs.map((spec) => this.registerTool(spec));
  }

  size(): number {
    return this.tools.size;
  }

  listConnectors(): readonly string[] {
    const names = new Set<string>();
    for (const spec of this.tools.values()) {
      names.add(spec.connector);
    }
    return [...names].sort();
  }

  searchTools(query = "", limit = 25): readonly VirtualConnectorSummary[] {
    const normalized = query.trim().toLowerCase();
    const out: VirtualConnectorSummary[] = [];
    for (const [qualifiedName, spec] of this.tools) {
      if (
        normalized.length > 0 &&
        !qualifiedName.toLowerCase().includes(normalized) &&
        !spec.description.toLowerCase().includes(normalized)
      ) {
        continue;
      }
      out.push({
        connector: spec.connector,
        name: spec.name,
        qualifiedName,
        description: spec.description,
        readOnly: ownField(spec, "readOnly") === true,
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  getToolSchema(qualifiedName: string): Readonly<Record<string, unknown>> | undefined {
    return this.tools.get(qualifiedName)?.inputSchema;
  }

  async invokeTool(
    qualifiedName: string,
    args: Readonly<Record<string, unknown>>,
    context: VirtualConnectorCallContext,
    maxOutputChars: number = DEFAULT_MAX_OUTPUT_CHARS,
  ): Promise<VirtualConnectorCallReceipt> {
    const allowed = ownField(context, "allowedTools");
    if (
      allowed !== undefined &&
      !allowed.includes("*") &&
      !allowed.includes(qualifiedName)
    ) {
      return {
        qualifiedName,
        ok: false,
        rawBytes: 0,
        filteredBytes: 0,
        reductionRatio: 0,
        output: null,
        error: `Worker ${context.workerId} is not authorized to call ${qualifiedName}.`,
      };
    }

    const spec = this.tools.get(qualifiedName);
    if (spec === undefined) {
      return {
        qualifiedName,
        ok: false,
        rawBytes: 0,
        filteredBytes: 0,
        reductionRatio: 0,
        output: null,
        error: `Unknown virtual connector tool: ${qualifiedName}`,
      };
    }

    try {
      const raw = await spec.execute(args, context);
      const { filtered, rawBytes, filteredBytes } = filterVirtualToolOutput(raw, maxOutputChars);
      const reductionRatio = rawBytes > 0 ? Math.max(0, 1 - filteredBytes / rawBytes) : 0;
      return {
        qualifiedName,
        ok: true,
        rawBytes,
        filteredBytes,
        reductionRatio,
        output: filtered,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        qualifiedName,
        ok: false,
        rawBytes: 0,
        filteredBytes: 0,
        reductionRatio: 0,
        output: null,
        error: message,
      };
    }
  }

  /** Execute multiple virtual connector calls in a single Code-Mode turn. */
  async executeBatch(
    calls: readonly VirtualConnectorBatchCall[],
    context: VirtualConnectorCallContext,
    maxOutputChars: number = DEFAULT_MAX_OUTPUT_CHARS,
  ): Promise<VirtualConnectorBatchResult> {
    const receipts = await Promise.all(
      calls.map((call) => this.invokeTool(call.qualifiedName, call.args, context, maxOutputChars)),
    );
    let totalRawBytes = 0;
    let totalFilteredBytes = 0;
    for (const receipt of receipts) {
      totalRawBytes += receipt.rawBytes;
      totalFilteredBytes += receipt.filteredBytes;
    }
    const aggregateReductionRatio =
      totalRawBytes > 0 ? Math.max(0, 1 - totalFilteredBytes / totalRawBytes) : 0;
    return {
      receipts,
      totalRawBytes,
      totalFilteredBytes,
      aggregateReductionRatio,
    };
  }
}
