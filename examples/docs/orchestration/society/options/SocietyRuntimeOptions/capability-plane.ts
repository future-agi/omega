// SocietyRuntimeOptions.capabilityPlane (SocietyCapabilityPlaneRuntimeOptions). Ana's research
// artifact shares a tool she wrote, with its test; the plane runs the test in a sandbox, publishes
// the tool because her line asks, and hands it to Cy as a callable tool before the review.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSkillLibrary,
  LocalSandbox,
  runSociety,
  type MemoryEmbedder,
  type SocietyCapabilityPlaneRuntimeOptions
} from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";

const TOOL = {
  name: "count_lines",
  description: "Counts the lines of a text",
  code: "function run(input){ return String(input.text).split(String.fromCharCode(10)).length; }",
  tests: [{ name: "two lines", input: { text: "a\nb" }, expected: 2 }]
};
const line = (tool: object) => `CAPABILITY: ${JSON.stringify(tool)}`;

const sandbox = new LocalSandbox({ // (1)
  mode: "local", root: mkdtempSync(join(tmpdir(), "plane-")), inheritEnv: false
});

type Plane = Omit<SocietyCapabilityPlaneRuntimeOptions, "enabled">;

async function share(plane: Plane, artifact = line({ ...TOOL, publish: true })) { // (2)
  let reviewerGot: string[] = [];
  const result = await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk" }, {
    ...base(),
    capabilityPlane: { enabled: true, sandbox, ...plane }, // (3)
    workerExecutor: async ({ subtaskId, context }) => {
      if (subtaskId === "review") { // (4)
        reviewerGot = (context.adoptedTools ?? []).map((tool) =>
          `${tool.name}, approval ${tool.annotations?.approval?.mode}`);
      }
      return subtaskId === "research" ? `Two facts found.\n${artifact}` : "Both facts hold.";
    }
  });
  return {
    events: (result.societyCapabilityEvents ?? [])
      .map((event) => [event.kind, event.toolName, event.adoptedBy && `by ${event.adoptedBy}`, event.reason]
        .filter(Boolean).join(" ")),
    reviewerGot
  };
}

export async function main() {
  let embedded = 0;
  const embedder: MemoryEmbedder = {
    id: "letter-count",
    embed: (text) => { embedded += 1; return [text.length, 1]; }
  };
  const library = createSkillLibrary(embedder);
  const shared = await share({ skillLibrary: library }); // (5)
  const stored = library.all().map((entry) =>
    `${entry.scope} by ${entry.authorAgentId}, parent ${entry.lineageParentKey ?? "-"}`);
  const embedderCalls = embedded;
  embedded = 0;
  await share({ embedder });
  return {
    shared,
    stored,
    libraryUsedItsEmbedder: embedderCalls > 0,
    defaultLibraryUsedEmbedder: embedded > 0,
    notAsked: await share({ autoPublish: false }, line(TOOL)), // (6)
    autoPublish: await share({}, line(TOOL)),
    failingTest: await share({}, line({ ...TOOL, tests: [{ input: { text: "a" }, expected: 2 }], publish: true })),
    publishedNotAdopted: await share({ autoAdopt: false }),
    customMarker: await share({
      forgedToolExtractor: ({ artifact }) => // (7)
        artifact.includes("TOOL count_lines")
          ? [{ toolName: "count_lines", description: TOOL.description, code: TOOL.code, tests: TOOL.tests, publish: true }]
          : []
    }, "TOOL count_lines")
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
