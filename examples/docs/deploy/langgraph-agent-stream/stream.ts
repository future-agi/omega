import { StudioSseParser } from "@omega/studio-protocol/client";

type Message = { type: "human" | "ai"; content: string; id: string };

export async function streamReply(apiUrl: string, apiKey: string, assistant = "support", prompt = "hello") {
  const request = async (route: string, body?: object) => {
    const response = await fetch(new URL(route, apiUrl), {
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
    });
    if (!response.ok) throw new Error(`${route}: HTTP ${response.status}`);
    return response;
  };
  const { thread_id } = await (await request("/threads", {})).json() as { thread_id: string };
  const thread = `/threads/${encodeURIComponent(thread_id)}`;
  const response = await request(`${thread}/runs/stream`, {
    assistant_id: assistant,
    input: { messages: [{ role: "user", content: prompt }] },
    stream_mode: "messages-tuple"
  });

  let reply = "";
  const parser = new StudioSseParser(({ event, data }) => {
    if (event === "error") throw new Error(data);
    if (event === "messages") {
      const [chunk] = JSON.parse(data) as [{ content: string }, object];
      reply += chunk.content;
    }
  });
  if (response.body === null) throw new Error("No stream body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const { values } = await (await request(`${thread}/state`)).json() as { values: { messages: Message[] } };
  return { reply, messages: values.messages };
}
