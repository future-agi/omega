// Test plumbing, not shown on the page: the scripted model that plays every agent of the research
// society in CI. It reads what the model was shown on each request (which agent from the system
// prompt, the task from the last user message, this run's tool results) and answers as a model
// would. The replay serves each answer in OpenAI's wire format, so the real OpenAI provider code
// parses it; the runtime, the tools, the forge, the checks, the ledger and the graph are all real.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

/** The facets the planner returns. The researchers recognise their facet by these questions. */
export const PLAN = [
  { id: "cost", question: "What does a battery bus cost to run per km, against a diesel bus?" },
  { id: "winter", question: "How much range does a battery bus keep in a Norhaven winter?" },
  { id: "depot", question: "Can the Harbour depot get the power to charge a battery fleet?" }
];

/** The tool the tool writer writes when a researcher asks for `percent_change`. */
export const PERCENT_CHANGE_TOOL = {
  code: "function percent_change(input) { " +
    "return { percent: Math.round(((input.to - input.from) / input.from) * 1000) / 10 }; }",
  description: "The percent change from one number to another, to one decimal place.",
  tests: [
    { name: "1.31 to 0.92", input: { from: 1.31, to: 0.92 }, assertion: "equals", expected: { percent: -29.8 } },
    { name: "80 to 100", input: { from: 80, to: 100 }, assertion: "equals", expected: { percent: 25 } }
  ],
  inputSchema: { from: { type: "number" }, to: { type: "number" } }
};

const lastUser = (view: ModelRequestView) =>
  view.messages.filter((message) => message.role === "user").at(-1)?.text ?? "";

/** This run's tool results by call id. Each researcher run is a fresh run, so all are its own. */
function resultsOf(view: ModelRequestView): Map<string, Record<string, unknown>> {
  const done = new Map<string, Record<string, unknown>>();
  for (const result of view.toolResults) {
    try {
      done.set(result.callId, JSON.parse(result.output) as Record<string, unknown>);
    } catch {
      done.set(result.callId, { text: result.output });
    }
  }
  return done;
}

const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });
const firstUrl = (search: Record<string, unknown> | undefined, skip?: RegExp) =>
  ((search?.results ?? []) as { url: string; publisher: string }[])
    .find((result) => skip === undefined || !skip.test(result.publisher))?.url ?? "";

function costResearcher(done: Map<string, Record<string, unknown>>): ReplyOptions {
  const report = "https://transit.norhaven.test/annual-report-2025";
  if (!done.has("cost_search")) {
    return { toolCalls: [call("cost_search", "web_search", { query: "battery bus running cost per km" })] };
  }
  if (!done.has("cost_read")) {
    return { toolCalls: [call("cost_read", "read_source", { url: firstUrl(done.get("cost_search")) })] };
  }
  if (!done.has("cost_fleet")) {
    const fleet = "Norhaven Transit owns the Harbour depot and runs 120 diesel buses.";
    return { toolCalls: [call("cost_fleet", "note_claim", { claim: fleet, quote: fleet, url: report })] };
  }
  if (!done.has("cost_forge")) {
    const reason = "I need the percent change from 1.31 to 0.92 EUR per km, and no tool computes it.";
    return { toolCalls: [call("cost_forge", "forge_tool", { capability: "percent_change", reason })] };
  }
  if (done.get("cost_forge")?.adopted === true && !done.has("cost_percent")) {
    return { toolCalls: [call("cost_percent", "percent_change", { from: 1.31, to: 0.92 })] };
  }
  const percent = done.get("cost_percent")?.percent;
  if (typeof percent === "number" && !done.has("cost_claim")) {
    const claim = `A battery bus costs 0.92 EUR per km to run against 1.31 EUR for a diesel bus, ` +
      `${Math.abs(percent)}% less.`;
    const quote = "In 2025 a diesel bus cost 1.31 EUR per km to run. The six battery buses on trial " +
      "cost 0.92 EUR per km to run";
    return { toolCalls: [call("cost_claim", "note_claim", { claim, quote, url: report })] };
  }
  return { text: "A battery bus costs 29.8% less per km to run than a diesel bus. The six on trial " +
    "show 0.92 EUR against 1.31 EUR." };
}

function winterResearcher(input: string, done: Map<string, Record<string, unknown>>): ReplyOptions {
  const challenged = /not accepted/.test(input);
  if (!done.has("winter_search")) {
    const query = challenged ? "independent trial battery bus winter range" : "battery bus range in winter";
    return { toolCalls: [call("winter_search", "web_search", { query })] };
  }
  if (!done.has("winter_read")) {
    const skip = challenged ? /maker/ : undefined; // the reviewer asked for a source that sells nothing
    return { toolCalls: [call("winter_read", "read_source", { url: firstUrl(done.get("winter_search"), skip) })] };
  }
  const page = done.get("winter_read")!;
  if (!done.has("winter_claim")) {
    const note = String(page.url).includes("voltbus")
      ? { claim: "Battery buses keep 95% of their range at -15 °C.",
          quote: "The VoltBus E12 keeps 95% of its range at -15 °C" }
      : { claim: "Across 14 cities, battery buses lost 31% of their range at -15 °C, and buses with " +
            "a diesel cab heater lost 12%.",
          quote: "Across 14 cities, battery buses lost 31% of their range at -15 °C. Cab heating used " +
            "most of the extra energy. Buses with a diesel cab heater lost 12%." };
    return { toolCalls: [call("winter_claim", "note_claim", { ...note, url: page.url })] };
  }
  return { text: challenged
    ? "An independent trial across 14 cities measured a 31% range loss at -15 °C, 12% with a diesel " +
      "cab heater."
    : "Battery buses keep 95% of their range at -15 °C, according to VoltBus." };
}

function depotResearcher(done: Map<string, Record<string, unknown>>): ReplyOptions {
  if (!done.has("depot_search")) {
    return { toolCalls: [call("depot_search", "web_search", { query: "Harbour depot chargers power" })] };
  }
  if (!done.has("depot_read")) {
    return { toolCalls: [call("depot_read", "read_source", { url: firstUrl(done.get("depot_search")) })] };
  }
  if (!done.has("grid_search")) {
    return { toolCalls: [call("grid_search", "web_search", { query: "Eastside substation capacity" })] };
  }
  if (!done.has("grid_read")) {
    return { toolCalls: [call("grid_read", "read_source", { url: firstUrl(done.get("grid_search")) })] };
  }
  if (!done.has("depot_forge")) {
    const reason = "Live load on the Eastside substation would show today's headroom.";
    return { toolCalls: [call("depot_forge", "forge_tool", { capability: "fetch_grid_load", reason })] };
  }
  if (!done.has("depot_c1")) {
    const plan = String(done.get("depot_read")!.url);
    const grid = String(done.get("grid_read")!.url);
    const notes = [
      { claim: "A full battery fleet needs 40 overnight chargers at the Harbour depot, and building " +
          "work takes 18 months.",
        quote: "A full battery fleet needs 40 overnight chargers at the Harbour depot. The Harbour " +
          "depot depends on the Eastside substation for power. Building work takes 18 months.",
        url: plan },
      { claim: "The Harbour depot depends on the Eastside substation for power.",
        quote: "The Harbour depot depends on the Eastside substation for power.", url: plan },
      { claim: "Norhaven Grid owns the Eastside substation, which has 8 MW of spare capacity.",
        quote: "Norhaven Grid owns the Eastside substation. The Eastside substation has 8 MW of " +
          "spare capacity.",
        url: grid },
      { claim: "40 overnight chargers draw about 6 MW, which leaves 2 MW spare.", // arithmetic by hand
        quote: "40 overnight chargers draw about 6 MW.", url: grid }
    ];
    return { toolCalls: notes.map((note, i) => call(`depot_c${i + 1}`, "note_claim", note)) };
  }
  return { text: "The depot needs 40 chargers and depends on the Eastside substation, which has 8 MW " +
    "spare. Forging a live grid-load tool was refused." };
}

function planner(): ReplyOptions {
  return { text: JSON.stringify({ facets: PLAN }) };
}

function toolWriter(): ReplyOptions {
  return { text: JSON.stringify(PERCENT_CHANGE_TOOL) };
}

function reviewer(view: ModelRequestView): ReplyOptions {
  const sources = new Map<string, string[]>();
  for (const line of lastUser(view).split("\n")) {
    const match = /^- \[(\w+)\] .* \(source: (.*)\)$/.exec(line);
    if (match) sources.set(match[1]!, [...(sources.get(match[1]!) ?? []), match[2]!]);
  }
  const verdicts = [...sources].map(([facet, publishers]) =>
    publishers.every((publisher) => /maker/.test(publisher))
      ? { facet, verdict: "challenge", reason: `Its only source is ${publishers[0]}, writing about its own bus.` }
      : { facet, verdict: "accept", reason: "Independent sources state it." });
  return { text: JSON.stringify({ verdicts }) };
}

function writer(view: ModelRequestView): ReplyOptions {
  const input = lastUser(view);
  const finding = (start: string) => {
    const line = input.split("\n").find((l) => new RegExp(`^\\[\\d+\\] ${start}`).test(l));
    return line?.slice(0, line.indexOf("]") + 1) ?? "[0]";
  };
  const [cost, fleet, chargers, depends, grid, trial, maker] = [
    "A battery bus costs", "Norhaven Transit owns", "A full battery fleet", "The Harbour depot depends",
    "Norhaven Grid owns", "Across 14 cities", "Battery buses keep"
  ].map(finding);
  const sentences = [
    `A battery bus costs 0.92 EUR per km to run against 1.31 EUR for a diesel bus, 29.8% less ${cost}.`,
    ...(/last draft was refused/.test(input)
      ? []
      : ["Moving all 120 buses would save about 4 million EUR a year."]), // (the refused sentence)
    `VoltBus says its bus keeps 95% of its range at -15 °C ${maker}, but an independent trial across ` +
      `14 cities measured a 31% loss, and 12% with a diesel cab heater ${trial}.`,
    `The Harbour depot needs 40 overnight chargers and 18 months of building work ${chargers}.`,
    `It depends on the Eastside substation ${depends}, which Norhaven Grid owns and which has 8 MW of ` +
      `spare capacity ${grid}.`,
    `Norhaven Transit owns the depot and runs 120 diesel buses ${fleet}.`,
    `Recommendation: move to battery buses with diesel cab heaters once the depot's chargers are built ` +
      `${cost}${trial}${chargers}.`
  ];
  return { text: sentences.join(" ") };
}

/** The scripted model: one reply per request, from what that request showed the model. */
export function societyModel(view: ModelRequestView): ReplyOptions {
  if (view.system.includes("You plan research")) return planner();
  if (lastUser(view).startsWith("You are a tool-forging codegen engine")) return toolWriter();
  if (view.system.includes("You review research findings")) return reviewer(view);
  if (view.system.includes("You write a short research report")) return writer(view);
  if (view.system.includes("You research one facet")) {
    const input = view.messages.find((message) => message.role === "user")?.text ?? "";
    const done = resultsOf(view);
    if (input.startsWith(PLAN[0]!.question)) return costResearcher(done);
    if (input.startsWith(PLAN[1]!.question)) return winterResearcher(input, done);
    if (input.startsWith(PLAN[2]!.question)) return depotResearcher(done);
  }
  throw new Error(`The scripted model does not play this agent: ${view.system.slice(0, 80)}`);
}
