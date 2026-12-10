// tool-context-suitability - keep archived tools matched to the benchmark runtime.
//
// TB2/SWE solve inside task containers or repos through adapter tools. A forged
// sandbox helper that reads "local paths" runs in the forge sandbox, not in the
// task container, so exposing it through search_tools wastes turns. Pure
// content-in/content-out helpers remain useful across benchmarks.

import { fileURLToPath } from "node:url";

export const TOOL_CONTEXT_SUITABILITY_PROTOCOL = "omega-tool-context-suitability/v0";

const CONTAINER_BENCHES = new Set(["tb2", "swe", "swe_pro", "swe-pro", "swepro"]);
const PURE_PAYLOAD_KEYS = new Set([
  "content",
  "contents",
  "text",
  "input_text",
  "source",
  "source_text",
  "data",
  "json",
  "payload",
  "stdin",
  "string",
  "code",
]);

function normalize(value = "") {
  return String(value || "").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

function toolName(tool = {}) {
  return String((tool && (tool.name || tool.id || (tool.spec && tool.spec.name))) || "");
}

function toolDescription(tool = {}) {
  return String((tool && (tool.description || tool.capability || (tool.spec && tool.spec.description))) || "");
}

function toolSchema(tool = {}) {
  try {
    return tool.inputSchema || tool.inputSchemaProperties || tool.parameters || (tool.spec && tool.spec.inputSchema) || {};
  } catch {
    return {};
  }
}

function collectTokens(value, out = []) {
  if (value === null || value === undefined) return out;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTokens(item, out);
    return out;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      out.push(String(key));
      collectTokens(child, out);
    }
  }
  return out;
}

function collectSchemaKeys(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectSchemaKeys(item, out);
    return out;
  }
  for (const [key, child] of Object.entries(value)) {
    out.push(String(key));
    collectSchemaKeys(child, out);
  }
  return out;
}

export function isContainerBenchmark(benchmark = "") {
  const b = String(benchmark || "").toLowerCase();
  if (CONTAINER_BENCHES.has(b)) return true;
  return /^tb2\b/.test(b) || /^swe\b/.test(b);
}

export function hasPurePayloadInput(schema = {}) {
  const keys = collectSchemaKeys(schema).map((key) => key.toLowerCase());
  return keys.some((key) => PURE_PAYLOAD_KEYS.has(key));
}

export function hasLocalPathRuntimeSignal(tool = {}) {
  const schema = toolSchema(tool);
  const text = normalize([
    toolName(tool),
    toolDescription(tool),
    collectTokens(schema).join(" "),
  ].join(" "));
  return /\b(local file|local files|file path|filepath|directory path|working directory|workspace|repo path|repository path|socket path)\b/.test(text) ||
    /\b(read|write|list|open|parse|inspect|stat|walk|extract)\b.{0,80}\b(file|files|directory|folder|path|workspace|repo|repository)\b/.test(text) ||
    /\b(file|files|directory|folder|path|workspace|repo|repository)\b.{0,80}\b(read|write|list|open|parse|inspect|stat|walk|extract)\b/.test(text);
}

export function toolContextSuitability(tool = {}, { benchmark = "" } = {}) {
  const bench = String(benchmark || "").toLowerCase();
  if (!isContainerBenchmark(bench)) {
    return {
      protocol: TOOL_CONTEXT_SUITABILITY_PROTOCOL,
      suitable: true,
      benchmark: bench,
      reason: "not-container-benchmark",
      tool: toolName(tool),
    };
  }

  const schema = toolSchema(tool);
  const localPath = hasLocalPathRuntimeSignal(tool);
  const purePayload = hasPurePayloadInput(schema);
  const suitable = !localPath || purePayload;
  return {
    protocol: TOOL_CONTEXT_SUITABILITY_PROTOCOL,
    suitable,
    benchmark: bench,
    reason: suitable
      ? (localPath ? "content-capable-local-helper" : "no-local-path-signal")
      : "container-benchmark-file-only-tool",
    tool: toolName(tool),
    localPath,
    purePayload,
  };
}

export function isToolSuitableForContext(tool = {}, opts = {}) {
  return toolContextSuitability(tool, opts).suitable;
}

export function filterToolsForContext(tools = [], opts = {}) {
  const kept = [];
  const rejected = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    const verdict = toolContextSuitability(tool, opts);
    if (verdict.suitable) kept.push(tool);
    else rejected.push(verdict);
  }
  return { kept, rejected };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[tool-context-suitability-selftest] FAIL " + name);
    }
  };

  const pathOnly = {
    name: "list_files_in_a_given_directory_path",
    description: "List files in a given directory path.",
    inputSchemaProperties: { directory_path: { type: "string" }, recursive: { type: "boolean" } },
  };
  const contentCapable = {
    name: "measure_compressed_file_size_with_gzip",
    description: "Measure compressed file size with gzip from file_path or raw content.",
    inputSchemaProperties: { file_path: { type: "string" }, content: { type: "string" } },
  };
  const pure = {
    name: "calculate_the_gzip_compressed_size_of_a_string",
    description: "Calculate gzip compressed size of a string.",
    inputSchemaProperties: { content: { type: "string" } },
  };
  const web = {
    name: "web_fetch",
    description: "Fetch a web page URL.",
    inputSchema: { url: "string" },
  };

  ok("tb2 rejects file-only path helpers", toolContextSuitability(pathOnly, { benchmark: "tb2" }).suitable === false);
  ok("swe rejects file-only path helpers", toolContextSuitability(pathOnly, { benchmark: "swe" }).reason === "container-benchmark-file-only-tool");
  ok("tb2 allows content-capable helpers", toolContextSuitability(contentCapable, { benchmark: "tb2" }).suitable === true);
  ok("tb2 allows pure helpers", toolContextSuitability(pure, { benchmark: "tb2" }).suitable === true);
  ok("tb2 allows web helpers", toolContextSuitability(web, { benchmark: "tb2" }).suitable === true);
  ok("arc keeps path helpers available", toolContextSuitability(pathOnly, { benchmark: "arc" }).suitable === true);

  const filtered = filterToolsForContext([pathOnly, contentCapable, web], { benchmark: "tb2" });
  ok("filter returns kept and rejected evidence", filtered.kept.length === 2 && filtered.rejected.length === 1 && filtered.rejected[0].tool === pathOnly.name);

  console.log("[tool-context-suitability-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  runSelftest();
}
