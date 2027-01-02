// A model on your own endpoint, shown on chat/setup-and-login: `--backend gateway` sends the chat to
// any OpenAI-compatible Chat Completions server named by OMEGA_MODEL_BASE_URL. Here a scripted model
// on 127.0.0.1 plays that server (in your setup it is Ollama, vLLM, LM Studio or a hosted gateway):
// it reads the README with the chat's own `file_read` tool, then answers. The transcript shows the
// turn and what the endpoint received. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/local-model.ts
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";
import { gatewayEnv, startScriptedModel, textOf } from "./scripted-model.ts";

export async function main() {
  const box = sandbox({ files: { "README.md": "# Billing service\nIssues invoices every Monday.\n" } });
  const model = await startScriptedModel({
    "Summarize the README": [
      { tool: "file_read", args: { path: "README.md" } },
      { text: "The billing service issues invoices every Monday." }
    ]
  });
  try {
    const env = cleanEnv(box.home, { ...gatewayEnv(model, "qwen3"), OMEGA_OFFLINE: "" });
    const run = await omega(["chat", "--backend", "gateway", "--json"], {
      cwd: box.project,
      env,
      input: "Summarize the README\n"
    });
    const turn = records(run.stdout).find((record) => record.turn === 1)!;
    const chatRequests = model.requests.filter((request) => request.toolNames.length > 0);
    const second = chatRequests[1];
    const toolMessage = second?.messages.find((message) => message.role === "tool");
    const lines = [
      ...turn.toolResults.map((result: { name: string; ok: boolean; summary: string }) => `tool   ${result.name} -> ${result.ok ? "ok" : "refused"} (${result.summary})`),
      `reply  ${turn.content}`,
      "",
      "What the endpoint received:",
      `  requests with tools: ${chatRequests.length}  model=${chatRequests[0]?.model}  stream=${chatRequests[0]?.stream}`,
      `  tools offered: ${chatRequests[0]?.toolNames.join(", ")}`,
      `  request 2 carries the tool result: ${textOf(toolMessage?.content).includes("Issues invoices every Monday.")}`
    ];
    for (const line of lines) console.log(line);
    return { lines, turn, requests: model.requests, status: run.status };
  } finally {
    await model.close();
    box.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
