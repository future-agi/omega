// A keyless stand-in for the upgrade pair in this directory. Asked to add a tool, it calls
// forge_tool to add `slugify`, with a smoke test, then says whether the tool was added. Asked to
// "Slugify <title>", it calls slugify and answers with the tool's reply. It records the tool names
// each request offered, so a test can check whether the model ever saw `slugify`.
import type { ModelProvider, ModelRequest } from "@omega/core";

export const SLUGIFY_CODE =
  'const slugify = (input) => String(input.text).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")';

export function builderModel(): ModelProvider & { readonly offered: string[][] } {
  const offered: string[][] = [];
  return {
    id: "builder-model",
    supports: ["text"],
    offered,
    async generate(request: ModelRequest) {
      offered.push(request.tools.map((schema) => schema.name));
      const lastUser = request.messages.map((message) => message.role).lastIndexOf("user");
      const input = String(request.messages[lastUser]?.content ?? "");
      const toolReply = request.messages.slice(lastUser + 1).find((message) => message.role === "tool");
      if (input.startsWith("Slugify ")) {
        if (toolReply === undefined) {
          const text = input.slice("Slugify ".length);
          return { content: "", toolCalls: [{ id: "s1", name: "slugify", arguments: { text } }] };
        }
        return { content: String(toolReply.content) };
      }
      if (toolReply === undefined) {
        return {
          content: "",
          toolCalls: [
            {
              id: "f1",
              name: "forge_tool",
              arguments: {
                name: "slugify",
                description: "Turn a title into a URL slug.",
                code: SLUGIFY_CODE,
                smokeTest: { input: { text: "Hello World" }, expected: "hello-world" }
              }
            }
          ]
        };
      }
      const added = String(toolReply.content).includes('"attached":true');
      return { content: added ? "slugify was added to the toolkit." : "I could not add the tool." };
    }
  };
}
