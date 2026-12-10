// Scripted OpenAI Responses replies for the streamed MCP approval example: a streamed turn that asks for approval, then a non-streamed round that answers.
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "docs", name: "search", arguments: "{\"query\":\"rotate key\"}" };

function sse(output: readonly Record<string, unknown>[]): Response {
  const events = [
    { type: "response.created", response: { id: "resp_s", model: "gpt-5.4", status: "in_progress", output: [] } },
    ...output.flatMap((item, index) => [{ type: "response.output_item.added", output_index: index, item }, { type: "response.output_item.done", output_index: index, item }]),
    { type: "response.completed", response: { id: "resp_s", model: "gpt-5.4", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } } }
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

export function replies() {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream === true) return sse([ASK]);
    return Response.json({ id: "resp_2", model: "gpt-5.4", status: "completed", output: [
      { type: "mcp_call", id: "mcp_1", server_label: "docs", name: "search", arguments: "{\"query\":\"rotate key\"}", output: "Settings > Keys" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Open Settings, then Keys." }] }
    ] });
  };
  return { bodies, fetchImpl };
}

