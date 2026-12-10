// attributeAllowlist: the span attribute keys allowed on the wire. Here the session id is removed.
import {
  CompositeTraceSink,
  InMemoryTraceSink,
  OTEL_SPAN_ATTRIBUTE_ALLOWLIST,
  OtelEgressSink,
  runAgent
} from "@omega/core";

const helper = {
  id: "helper",
  name: "Helper",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini"
};

export async function main(collector = "http://localhost:4318", narrowed = true) {
  const withoutSessions = new Set(
    [...OTEL_SPAN_ATTRIBUTE_ALLOWLIST].filter((key) => key !== "session.id") // (1)
  );
  const egress = new OtelEgressSink({
    endpoint: collector,
    ...(narrowed ? { attributeAllowlist: withoutSessions } : {})
  });
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]);
  await runAgent(helper, { input: "What is 2 + 2?", sessionId: "customer-8812" }, { trace });
  await egress.flush();
  egress.close();
  return egress.stats();
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
