import { createHash } from "node:crypto";
import { ToolRegistry, defineTool, type ContentPart, type JsonObject, type JsonValue } from "@omega/core";
import {
  terminalBenchBridgeCommandIntegrityViolation,
  terminalBenchBridgeIntegrityPolicyFromEnv
} from "./official-bridge-integrity.js";

export interface TerminalToolOptions {
  readonly maxStdoutChars?: number;
  readonly maxStderrChars?: number;
  readonly maxListEntries?: number;
  readonly highCardinalityListThreshold?: number;
  readonly highCardinalityListMaxEntries?: number;
  readonly defaultTimeoutMs?: number;
}

interface TerminalBenchHarnessWriteRedirect extends JsonObject {
  readonly protocol: "omega-terminal-bench-harness-write-redirect/v0";
  readonly blocked: true;
  readonly blockedKind: "read-only-harness-write";
  readonly token: string;
  readonly reason: string;
  readonly message: string;
  readonly integrityViolationRecorded: false;
  readonly nextAllowedProbePath: "/tmp/omega_probe_<task>.py";
  readonly suggestedProbeVerifierCommand: "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py";
  readonly suggestedProbeRunCommand: "PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py";
}

export function registerTerminalTools(registry = new ToolRegistry(), options: TerminalToolOptions = {}): ToolRegistry {
  const maxStdoutChars = options.maxStdoutChars ?? 20_000;
  const maxStderrChars = options.maxStderrChars ?? 12_000;
  const maxListEntries = boundedMaxEntries(options.maxListEntries, 200);
  const highCardinalityListThreshold = boundedPositiveInteger(options.highCardinalityListThreshold, 500);
  const highCardinalityListMaxEntries = boundedMaxEntries(options.highCardinalityListMaxEntries, 20);
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;

  registry.register(
    defineTool({
      name: "terminal.exec",
      description: "Run a shell command inside the active sandbox and return bounded stdout/stderr.",
      inputSchema: {
        type: "object",
        properties: {
          cmd: { type: "string", description: "Shell command to execute with bash -lc." },
          cwd: { type: "string", description: "Directory relative to the sandbox root." },
          timeoutMs: { type: "number", description: "Execution timeout in milliseconds." },
          stdin: { type: "string", description: "Optional stdin content." }
        },
        required: ["cmd"]
      },
      annotations: {
        title: "Execute terminal command",
        destructive: true,
        openWorld: true,
        approval: {
          mode: "never",
          reason: "Terminal-Bench tools execute only inside the configured benchmark sandbox."
        }
      },
      async execute(input, context) {
        const stdin = optionalString(input, "stdin");
        const command = requiredString(input, "cmd");
        const cwd = optionalString(input, "cwd") ?? ".";
        const redirected = terminalBenchHarnessWriteRedirect(command, context.agent.metadata, context.metadata);
        if (redirected !== undefined) {
          return {
            commandSha256: terminalCommandSha256(command),
            commandPreview: redactCommandPreview(command),
            cwd,
            exitCode: 125,
            timedOut: false,
            stdout: "",
            stderr: redirected.message,
            ...redirected
          };
        }
        const result = await context.sandbox.run({
          command: "bash",
          args: ["-lc", command],
          cwd,
          timeoutMs: optionalNumber(input, "timeoutMs") ?? defaultTimeoutMs,
          ...(stdin !== undefined ? { stdin } : {})
        });

        if (result.exitCode === 0) {
          const benchmarkMetadata = firstBenchmarkLearningMetadata(context.agent.metadata, context.metadata);
          await context.learn({
            kind: "tool_success",
            content: `Command succeeded: ${requiredString(input, "cmd")}`,
            confidence: 0.72,
            source: "terminal.exec",
            tags: benchmarkMetadata
              ? ["terminal", "command", "success", "benchmark-private"]
              : ["terminal", "command", "success"],
            ...optionalMetadata(benchmarkMetadata)
          });
        }

        return {
          commandSha256: terminalCommandSha256(command),
          commandPreview: redactCommandPreview(command),
          cwd,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stdout: truncate(result.stdout, maxStdoutChars),
          stderr: truncate(result.stderr, maxStderrChars)
        };
      }
    })
  );

  registry.register(
    defineTool({
      name: "terminal.read_file",
      description: "Read a UTF-8 file from the active sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          maxEntries: { type: "number", description: "Maximum entries to return, capped by the tool." },
          offset: { type: "number", description: "Zero-based entry offset for paging large directories." }
        },
        required: ["path"]
      },
      annotations: {
        title: "Read file",
        readOnly: true
      },
      async execute(input, context) {
        return {
          path: requiredString(input, "path"),
          content: truncate(await context.sandbox.readFile(requiredString(input, "path")), maxStdoutChars)
        };
      }
    })
  );

  registry.register(
    defineTool({
      name: "terminal.view_image",
      description:
        "Show an image file from the sandbox to the model so it can SEE it directly (a board, screenshot, plot, diagram, photo). ALWAYS prefer this over trying to reconstruct, render, or OCR an image from text — a vision-capable model reads the pixels far more reliably than glyph-by-glyph guessing.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the image file in the sandbox." },
          mimeType: { type: "string", description: "Optional image MIME type; inferred from the extension when omitted." }
        },
        required: ["path"]
      },
      annotations: {
        title: "View image",
        readOnly: true,
        resultMedia: ["image"]
      },
      async execute(input, context) {
        const path = requiredString(input, "path");
        const mimeType = optionalString(input, "mimeType") ?? imageMimeFromPath(path);
        const quoted = shellSingleQuote(path);
        // Size guard: multimodal providers cap image payloads (~5MB). Refuse large files with a
        // concrete downscale hint rather than blowing the context window.
        const sizeRun = await context.sandbox.run({
          command: "bash",
          args: ["-lc", `wc -c < ${quoted} 2>/dev/null || echo -1`]
        });
        const bytes = Number((sizeRun.stdout ?? "").trim());
        if (!Number.isFinite(bytes) || bytes < 0) {
          throw new Error(`view_image: file not found or unreadable: ${path}`);
        }
        if (bytes > 4_500_000) {
          throw new Error(
            `view_image: image is ${bytes} bytes (> ~4.5MB cap). ` +
            `Downscale first, e.g. \`convert ${path} -resize 1568x1568\\> /tmp/omega_view.png\` ` +
            "(or Python/PIL), then view /tmp/omega_view.png."
          );
        }
        // base64 the binary in-sandbox (portable: GNU + BSD base64), strip newlines for a clean blob.
        const b64Run = await context.sandbox.run({
          command: "bash",
          args: ["-lc", `base64 ${quoted} | tr -d '\\n'`]
        });
        const data = (b64Run.stdout ?? "").trim();
        if (b64Run.exitCode !== 0 || data.length === 0) {
          throw new Error(`view_image: failed to read image ${path}: ${truncate(b64Run.stderr ?? "", 400)}`);
        }
        const part: ContentPart = { type: "image", data, mimeType };
        context.emitMedia?.([part]);
        return {
          path,
          bytes,
          mimeType,
          attached: true,
          note: "Image attached to this tool result — look at it directly; do not OCR or reconstruct it from text."
        };
      }
    })
  );

  registry.register(
    defineTool({
      name: "terminal.write_file",
      description: "Write a UTF-8 file inside the active sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" }
        },
        required: ["path", "content"]
      },
      annotations: {
        title: "Write file",
        destructive: true,
        idempotent: true,
        approval: {
          mode: "never",
          reason: "Terminal-Bench file writes execute only inside the configured benchmark sandbox."
        }
      },
      async execute(input, context) {
        const filePath = requiredString(input, "path");
        const redirected = terminalBenchHarnessWriteRedirect(`cat > ${JSON.stringify(filePath)}`, context.agent.metadata, context.metadata);
        if (redirected !== undefined) {
          return {
            path: filePath,
            bytes: 0,
            ...redirected
          };
        }
        await context.sandbox.writeFile(filePath, requiredString(input, "content"));
        return {
          path: filePath,
          bytes: Buffer.byteLength(requiredString(input, "content"), "utf8")
        };
      }
    })
  );

  registry.register(
    defineTool({
      name: "terminal.list_files",
      description: "List files in a sandbox directory.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" }
        },
        required: ["path"]
      },
      annotations: {
        title: "List files",
        readOnly: true
      },
      async execute(input, context) {
        const filePath = requiredString(input, "path");
        const listing = boundedDirectoryEntries(
          await context.sandbox.listFiles(filePath),
          input,
          maxListEntries,
          highCardinalityListThreshold,
          highCardinalityListMaxEntries
        );
        return {
          path: filePath,
          entries: listing.entries as JsonValue,
          ...listing.metadata
        };
      }
    })
  );

  return registry;
}

/** Infer an image MIME type from a file extension (defaults to image/png). */
function imageMimeFromPath(path: string): string {
  const ext = path.toLowerCase().slice(path.lastIndexOf(".") + 1);
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "png":
    default:
      return "image/png";
  }
}

/** Single-quote a path for safe use in `bash -lc` (escapes embedded single quotes). */
function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function requiredString(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value !== "string") {
    throw new Error(`Expected string field: ${key}`);
  }
  return value;
}

function optionalString(input: JsonObject, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(input: JsonObject, key: string): number | undefined {
  const value = input[key];
  return typeof value === "number" ? value : undefined;
}

function boundedDirectoryEntries(
  entries: readonly string[],
  input: JsonObject,
  defaultMaxEntries: number,
  highCardinalityThreshold: number,
  highCardinalityMaxEntries: number
): { readonly entries: readonly string[]; readonly metadata: JsonObject } {
  const sortedEntries = [...entries].sort();
  const totalEntries = sortedEntries.length;
  const requestedMaxEntries = boundedMaxEntries(optionalNumber(input, "maxEntries"), defaultMaxEntries);
  const highCardinality = totalEntries > highCardinalityThreshold;
  const maxEntries = highCardinality ? Math.min(requestedMaxEntries, highCardinalityMaxEntries) : requestedMaxEntries;
  const offset = boundedOffset(optionalNumber(input, "offset"));
  const page = sortedEntries.slice(offset, offset + maxEntries);
  const nextOffset = offset + page.length < totalEntries ? offset + page.length : undefined;
  const truncated = offset > 0 || nextOffset !== undefined;
  if (!truncated) {
    return { entries: page, metadata: {} };
  }
  return {
    entries: page,
    metadata: cleanJsonObject({
      totalEntries,
      offset,
      maxEntries,
      truncated: true,
      ...(highCardinality ? { highCardinality: true } : {}),
      omittedEntries: Math.max(0, totalEntries - page.length),
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      hint: highCardinality
        ? "High-cardinality directory listing was capped. Do not page through every entry; use terminal.exec with a focused find/stat/head/wc command for representative files, then implement and verify."
        : nextOffset !== undefined
        ? "Directory listing was capped. Re-run terminal.list_files with offset=nextOffset or use terminal.exec with a focused find/ls pattern."
        : "Directory listing was paged from a non-zero offset."
    })
  };
}

function boundedPositiveInteger(value: number | undefined, fallback: number): number {
  const parsed = value === undefined ? fallback : Math.trunc(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function boundedMaxEntries(value: number | undefined, fallback: number): number {
  const parsed = value === undefined ? fallback : Math.trunc(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.max(1, Math.min(parsed, 1000));
}

function boundedOffset(value: number | undefined): number {
  const parsed = value === undefined ? 0 : Math.trunc(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return parsed;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function terminalCommandSha256(command: string): string {
  return createHash("sha256").update(command.trim()).digest("hex");
}

/**
 * A credential value is one shell word: a run of double-quoted strings (backslash escapes kept inside), single-quoted
 * strings and unquoted characters with no blank between them. An unclosed quote runs to the end of the command.
 */
const COMMAND_PREVIEW_QUOTED_PART = String.raw`"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?`;
const COMMAND_PREVIEW_BEARER = /(Authorization:\s*Bearer\s+)[^\s'"]+/gi;
const COMMAND_PREVIEW_ASSIGNED_VALUE = new RegExp(
  String.raw`((?:api[_-]?key|access[_-]?token|token|password|secret)=)(?:${COMMAND_PREVIEW_QUOTED_PART}|[^\s'"])+`,
  "gi"
);
const COMMAND_PREVIEW_FLAG_VALUE = new RegExp(
  String.raw`((?:^|\s)-{1,2}[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|token|password|secret)\s+)(?:${COMMAND_PREVIEW_QUOTED_PART}|[^\s'"-])(?:${COMMAND_PREVIEW_QUOTED_PART}|[^\s'"])*`,
  "gi"
);
const COMMAND_PREVIEW_KEY_PREFIX = /\b(?:sk|hf)_[A-Za-z0-9_-]{12,}\b/g;
const REGEXP_REPLACE = RegExp.prototype[Symbol.replace];
const regExpReplace = (value: string, pattern: RegExp, replacement: string): string =>
  Reflect.apply(REGEXP_REPLACE, pattern, [value, replacement]) as string;

function redactCommandPreview(command: string): string {
  let redacted = regExpReplace(command, COMMAND_PREVIEW_BEARER, "$1[redacted]");
  redacted = regExpReplace(redacted, COMMAND_PREVIEW_ASSIGNED_VALUE, "$1[redacted]");
  redacted = regExpReplace(redacted, COMMAND_PREVIEW_FLAG_VALUE, "$1[redacted]");
  redacted = regExpReplace(redacted, COMMAND_PREVIEW_KEY_PREFIX, "[redacted]");
  return truncate(redacted, 300);
}

function terminalBenchHarnessWriteRedirect(
  command: string,
  ...metadataSources: readonly (JsonObject | undefined)[]
): TerminalBenchHarnessWriteRedirect | undefined {
  if (firstBenchmarkLearningMetadata(...metadataSources) === undefined) {
    return undefined;
  }
  const violation = terminalBenchBridgeCommandIntegrityViolation(command, terminalBenchBridgeIntegrityPolicyFromEnv());
  if (
    violation?.kind !== "read-only-harness-write" ||
    !isRedirectableHarnessProbeToken(violation.token) ||
    !isRedirectableHarnessProbeCommand(command)
  ) {
    return undefined;
  }
  const message = [
    `bridge: redirected read-only harness write before sandbox execution: ${violation.reason}`,
    "Do not retry this path. Root test_*.py/*_test.py, tests/, run-tests.sh, conftest.py, and pytest.ini are read-only harness surfaces.",
    "For a private probe, write under /tmp/omega_probe_<task>.py or use a non-harness filename, then run it explicitly.",
    "If the probe imports implementation files from /app, run it with PYTHONPATH=/app, for example PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py or PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py.",
    "For final proof, run an existing official verifier or a task-shaped command against the implementation artifact."
  ].join(" ");
  return {
    protocol: "omega-terminal-bench-harness-write-redirect/v0",
    blocked: true,
    blockedKind: violation.kind,
    token: violation.token,
    reason: violation.reason,
    message,
    integrityViolationRecorded: false,
    nextAllowedProbePath: "/tmp/omega_probe_<task>.py",
    suggestedProbeVerifierCommand: "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py",
    suggestedProbeRunCommand: "PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py"
  };
}

function isRedirectableHarnessProbeToken(token: string): boolean {
  return token === "tests" ||
    token === "test_*.py" ||
    token === "*_test.py" ||
    token === "test_*.sh" ||
    token === "*_test.sh";
}

function isRedirectableHarnessProbeCommand(command: string): boolean {
  if (/\b(?:rm|mv|chmod|chown|truncate)\b/.test(command)) {
    return false;
  }
  return /(?:>|>>|2>|&>)\s*/.test(command) ||
    /\btouch\b/.test(command) ||
    /\btee\b/.test(command) ||
    /\bpython3?\b[\s\S]*(?:open\(|write_text\()/.test(command);
}

function firstBenchmarkLearningMetadata(
  ...metadataSources: readonly (JsonObject | undefined)[]
): JsonObject | undefined {
  for (const metadata of metadataSources) {
    const benchmarkMetadata = benchmarkLearningMetadata(metadata);
    if (benchmarkMetadata !== undefined) {
      return benchmarkMetadata;
    }
  }
  return undefined;
}

function benchmarkLearningMetadata(agentMetadata?: JsonObject): JsonObject | undefined {
  if (agentMetadata?.benchmark !== "terminal-bench") {
    return undefined;
  }

  return {
    benchmark: "terminal-bench",
    taskId: typeof agentMetadata.taskId === "string" ? agentMetadata.taskId : "",
    noPromote: true,
    promotionAllowed: false,
    benchmarkPrivate: true,
    retention: "task-scoped"
  };
}

function optionalMetadata(metadata: JsonObject | undefined): { metadata: JsonObject } | Record<string, never> {
  return metadata ? { metadata } : {};
}
