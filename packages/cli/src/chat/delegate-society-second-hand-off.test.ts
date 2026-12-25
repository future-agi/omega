// The chat makes a new engine tool for each hand-off, so nothing may depend on what one tool remembers.
import { createOmega, type JsonObject, type Message, type ModelProvider } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createCooperativeDelegateSocietyTool } from "./delegate-society-wiring.js";
const text = (message: Message): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const lane = (id: string, more: JsonObject = {}): JsonObject => ({
  id,
  goal: `Read the page about ${id}`,
  role: "explore",
  independent: true,
  scope: ["docs"],
  successCriterion: `exactly "${id}.md" appears in the output`,
  ...more,
});
/** One turn of a lead that makes `handOffs` one after the other; `down` says which member calls fail. */
async function turn(
  handOffs: readonly (readonly JsonObject[])[],
  down: (lane: string, calls: number) => boolean,
) {
  const worked: string[] = [];
  const members: ModelProvider = {
    id: "members",
    supports: ["text"],
    billing: "free",
    async generate(request) {
      const id = /subtask (\S+):/.exec(request.messages.map(text).join("\n"))?.[1] ?? "?";
      worked.push(id);
      if (down(id, worked.length)) throw new Error("this page is refused");
      return { content: `${id}.md: read` };
    },
  };
  const tool = createCooperativeDelegateSocietyTool({ provider: members });
  const script = handOffs.map((children, place) => ({
    id: `call_${place}`,
    name: tool.name,
    arguments: {
      task: "Read every page of the docs folder about our plans and write a comparison table",
      children: [...children],
    },
  }));
  const lead: ModelProvider = {
    id: "lead",
    supports: ["text"],
    async generate() {
      const call = script.shift();
      return call === undefined ? { content: "All read." } : { content: "", toolCalls: [call] };
    },
  };
  const app = createOmega({
    providers: [lead],
    tools: [tool],
    autoTracing: false,
    approveTool: async () => ({ approved: true }), // the person at the chat says yes to the team
    agents: [
      { id: "lead", name: "Lead", instructions: "Delegate.", model: "lead", tools: [tool.name] },
    ],
  });
  return { content: (await app.run("lead", "go")).content, worked };
}
const note = (part: string): string =>
  `_Note: Explore did not finish the part "${part}", so it may be missing from this answer._\n\nAll read.`;
const inFirst = (_lane: string, calls: number): boolean => calls <= 2;
describe("two hand-offs in one turn of a chat", () => {
  const plans = [lane("prices"), lane("seats")];
  it("the same one again finishes what the first one did not, and nothing is told", async () => {
    const out = await turn([plans, plans], (id, calls) => id === "seats" && calls <= 2);
    expect(out.worked).toEqual(["prices", "seats", "prices", "seats"]);
    expect(out.content).toBe("All read.");
  });
  it("names the part that nobody did again, also when it reads like the one that was", async () => {
    const alike = ["before", "after"].map((id) => lane(id, { goal: "Run the test suite" }));
    const out = await turn([alike, [alike[1]!, lane("other")]], inFirst);
    expect(out.content).toBe(note("Run the test suite"));
    expect((await turn([plans, [plans[0]!, lane("other")]], inFirst)).content).toBe(
      note("Read the page about seats"),
    );
  });
});
