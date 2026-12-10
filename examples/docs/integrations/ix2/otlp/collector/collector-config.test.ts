// The OpenTelemetry Collector page's config, read as text (no YAML dependency): an OTLP/HTTP receiver
// for Omega's JSON, and one otlp_http exporter per backend with protobuf encoding, the backend's
// endpoint and its headers, every key read from the Collector's environment. CI starts no Collector;
// `otelcol validate` is the by-hand check the page names.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const CONFIG = readFileSync(new URL("./otel-collector-config.yaml", import.meta.url), "utf8");

type Node = string | string[] | { [key: string]: Node };

/** The block-style YAML subset the config uses: nested maps, scalars and `[a, b]` lists. */
function parseConfig(text: string): { [key: string]: Node } {
  const root: { [key: string]: Node } = {};
  const stack: { indent: number; map: { [key: string]: Node } }[] = [{ indent: -1, map: root }];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").replace(/^\s*#.*$/, "");
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    const match = /^([^:]+):(?:\s+(.*))?$/.exec(line.trim());
    assert.ok(match, `not a key: value line: ${raw}`);
    const [, key, value] = match;
    while (stack.at(-1)!.indent >= indent) stack.pop();
    const parent = stack.at(-1)!.map;
    if (value === undefined || value === "") {
      const child: { [key: string]: Node } = {};
      parent[key!] = child;
      stack.push({ indent, map: child });
    } else if (/^\[.*\]$/.test(value)) {
      parent[key!] = value.slice(1, -1).split(",").map((item) => item.trim());
    } else {
      parent[key!] = value;
    }
  }
  return root;
}

const config = parseConfig(CONFIG) as Record<string, Record<string, Record<string, Record<string, Record<string, string>>>>>;
const exporters = config.exporters as unknown as Record<string, { endpoint: string; encoding: string; headers: Record<string, string> }>;

/** The traces URL an otlp_http exporter posts to: its endpoint with /v1/traces appended. */
const tracesUrl = (endpoint: string) => `${endpoint.replace(/\/+$/, "")}/v1/traces`;

test("the receiver takes OTLP over HTTP on every interface, port 4318, where Omega posts", () => {
  assert.deepEqual(Object.keys(config.receivers!), ["otlp"]);
  assert.deepEqual(config.receivers!.otlp!.protocols, { http: { endpoint: "0.0.0.0:4318" } });
});

test("every exporter is otlp_http with protobuf encoding", () => {
  assert.deepEqual(Object.keys(exporters), ["otlp_http/langsmith", "otlp_http/phoenix"]);
  for (const [name, exporter] of Object.entries(exporters)) {
    assert.match(name, /^otlp_http\//);
    assert.equal(exporter.encoding, "proto", `${name} re-encodes as protobuf`);
  }
});

test("LangSmith: its OTLP endpoint, the API key from the environment, and the project header", () => {
  const langsmith = exporters["otlp_http/langsmith"]!;
  assert.equal(langsmith.endpoint, "https://api.smith.langchain.com/otel");
  assert.equal(tracesUrl(langsmith.endpoint), "https://api.smith.langchain.com/otel/v1/traces");
  assert.deepEqual(langsmith.headers, { "x-api-key": "${env:LANGSMITH_API_KEY}", "Langsmith-Project": "order-desk" });
});

test("Phoenix: the server's port 6006, where /v1/traces takes only protobuf, and the project header", () => {
  const phoenix = exporters["otlp_http/phoenix"]!;
  assert.equal(phoenix.endpoint, "http://phoenix:6006");
  assert.equal(tracesUrl(phoenix.endpoint), "http://phoenix:6006/v1/traces");
  assert.deepEqual(phoenix.headers, { "x-project-name": "order-desk" });
});

test("no credential is written in the file: every key-like header reads ${env:...}", () => {
  for (const [name, exporter] of Object.entries(exporters)) {
    for (const [header, value] of Object.entries(exporter.headers ?? {})) {
      if (/key|token|authorization|secret/i.test(header)) assert.match(value, /^\$\{env:[A-Z_]+\}$/, `${name} ${header}`);
    }
  }
});

test("the traces pipeline runs the receiver, the batch processor and every exporter", () => {
  assert.deepEqual(Object.keys(config.processors!), ["batch"]);
  const traces = config.service!.pipelines!.traces as unknown as Record<string, string[]>;
  assert.deepEqual(traces, {
    receivers: ["otlp"],
    processors: ["batch"],
    exporters: Object.keys(exporters)
  });
});
