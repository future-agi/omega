/**
 * Tool-call arguments in a trace are recorded, but redacted: a real `runAgent` whose scripted model calls a
 * tool with credentials in its arguments, traced to a recording Future AGI stand-in on 127.0.0.1 and to an
 * OTLP stand-in. Keyless and offline.
 *
 * The secrets are the kind shape-only detection cannot see: a prefix-less AWS secret access key and an
 * OAuth client secret, each next to its name (`aws_secret_access_key ...`, `"client_secret": ...`), as
 * 9a75fe046 began to mask. The Future AGI spans carry the arguments with the values masked; the OTLP
 * GenAI spans carry no arguments at all; the in-memory trace events carry no value either.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { agent, runAgent, tool } from "./framework.js";
import { FutureAgiTraceSink } from "./futureagi-tracing.js";
import { resolveOtelEgressFromEnv } from "./otel-egress.js";
import { CompositeTraceSink, InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider } from "./types.js";

interface Recorder {
  readonly server: Server;
  readonly url: string;
  readonly bodies: string[];
}

async function recorder(): Promise<Recorder> {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => { bodies.push(body); response.writeHead(200, { "content-type": "application/json" }).end("{}"); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, bodies };
}

const open: Server[] = [];
afterEach(async () => {
  for (const server of open.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A prefix-less 40-character AWS secret access key and a client secret: random, with digits and both cases. */
function secretLike(length: number): string {
  for (;;) {
    const value = randomBytes(length).toString("base64").replace(/[+/=]/g, "").slice(0, length);
    if (value.length === length && /\d/.test(value) && /[A-Z]/.test(value) && /[a-z]/.test(value)) return value;
  }
}

function deployer(awsSecret: string, clientSecret: string): { model: ModelProvider; spec: ReturnType<typeof agent> } {
  const model: ModelProvider = {
    id: "acme:ops-1",
    supports: ["text"],
    async generate(request) {
      const done = request.messages.some((message) => message.role === "tool");
      return done
        ? { content: "Configured.", usage: { inputTokens: 30, outputTokens: 3, totalTokens: 33 } }
        : {
            content: "",
            toolCalls: [{
              id: "call_1",
              name: "run_shell",
              arguments: {
                line: `aws configure set aws_secret_access_key ${awsSecret}`,
                config: { client_id: "desk-app", client_secret: clientSecret }
              }
            }],
            usage: { inputTokens: 20, outputTokens: 9, totalTokens: 29 }
          };
    }
  };
  const runShell = tool({
    name: "run_shell",
    description: "Run one shell line.",
    inputSchema: { line: "string", config: "object" },
    execute: () => ({ exitCode: 0 })
  } as never);
  return { model, spec: agent({ id: "ops", name: "Ops", instructions: "Configure the CLI.", model: model.id, tools: [runShell] }) };
}

describe("tool-call arguments in traces are redacted", () => {
  it("Future AGI spans carry the arguments with every secret value masked; OTLP spans and trace events carry none", async () => {
    const awsSecret = secretLike(40);
    const clientSecret = secretLike(32);
    const futureAgi = await recorder();
    const otlp = await recorder();
    open.push(futureAgi.server, otlp.server);
    const events = new InMemoryTraceSink();
    const fi = new FutureAgiTraceSink({ apiKey: "stand-in-api", secretKey: "stand-in-secret", url: `${futureAgi.url}/tracer/v1/traces`, captureContent: true, flushOnExit: false });
    const egress = resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: otlp.url, OTEL_SERVICE_NAME: "ops" })!;
    const { model, spec } = deployer(awsSecret, clientSecret);

    const result = await runAgent(spec, "Configure the AWS CLI.", { providers: [model], trace: new CompositeTraceSink([events, fi, egress]) });
    await fi.flush();
    fi.close();
    await egress.flush();
    egress.close();

    expect(result.content).toBe("Configured.");
    const sent = futureAgi.bodies.join("\n");
    // The tool span and the model span both carry the call's arguments, so the trace still says what ran...
    expect(sent).toContain("aws configure set aws_secret_access_key");
    expect(sent).toContain("desk-app");
    expect(sent).toMatch(/REDACTED|redacted/);
    // ...and no secret value reached the platform, the OTLP backend or the trace events.
    for (const [sink, text] of Object.entries({ futureAgi: sent, otlp: otlp.bodies.join("\n"), traceEvents: JSON.stringify(events.events) })) {
      expect(text, `${sink} carries the AWS secret`).not.toContain(awsSecret);
      expect(text, `${sink} carries the client secret`).not.toContain(clientSecret);
    }
    expect(otlp.bodies.length, "the OTLP stand-in received the trace").toBeGreaterThan(0);
    expect(otlp.bodies.join("\n")).toContain("execute_tool run_shell");
  });
});
