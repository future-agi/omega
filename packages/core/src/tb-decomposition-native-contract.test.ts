import { describe, expect, it } from "vitest";
import { decomposeTbTask } from "./tb-task-decomposition.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

/** The native route streams internal calls: answer its stream URL with the same reply as one SSE chunk. */
const vertexReply = (url: unknown, reply: unknown): Response => String(url).includes(":streamGenerateContent")
  ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } })
  : Response.json(reply);

describe("decomposition instructions at the native provider boundary", () => {
  it("sends the parser contract as a system instruction and still refuses malformed output", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let responseText = JSON.stringify({ mode: "society", subtasks: [
      { id: "inspect", objective: "Inspect source evidence", role: "explore", dependsOn: [], successCriterion: "Sources cited" },
      { id: "assemble", objective: "Assemble the evidence report", role: "package", dependsOn: ["inspect"], successCriterion: "Findings consolidated" },
    ] });
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "fixture-token",
      fetch: async (url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return vertexReply(url, { candidates: [{ content: { role: "model", parts: [{ text: responseText }] }, finishReason: "STOP" }] });
      },
    });
    const input = { taskInstruction: "Inspect the workspace and assemble a sourced report", preferDecomposition: true, model: provider };
    const result = await decomposeTbTask(input);
    const system = bodies[0]?.["systemInstruction"] as { parts?: Array<{ text?: string }> } | undefined;
    const instructions = system?.parts?.map((part) => part.text ?? "").join("\n") ?? "";
    expect(instructions).toContain('"mode": "society"');
    expect(instructions).toContain('"successCriterion"');
    expect(instructions).toContain("caller has already decided this work runs as a society");
    expect(instructions).toContain("Maximum 6 subtasks");
    expect(result.mode).toBe("society");
    if (result.mode === "society") expect(result.subtasks[1]?.dependsOn).toEqual(["inspect"]);

    responseText = "not a valid decomposition";
    expect(await decomposeTbTask(input)).toEqual({ mode: "single" });
    expect(bodies).toHaveLength(2);
  });
});
