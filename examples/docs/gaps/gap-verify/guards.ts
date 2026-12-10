// Verification options, the loop guards: what each setting of the anti-thrash guard, the route
// controller and the exploration controller changes, and when the repetition tracker speaks.
import {
  ExplorationController,
  RouteController,
  createAntiThrashGuard,
  createToolRepetitionTracker
} from "@omega/core";

const FAILURE = "TypeError at /src/a.ts:12: fetchRates is not a function";

export async function main() {
  const lines: string[] = [];
  const recommend = (options: Parameters<typeof createAntiThrashGuard>[0], failures: string[]) => {
    const guard = createAntiThrashGuard(options);
    return failures.map((text) => guard.record(text).recommendation).join(" ");
  };
  const same = [FAILURE, FAILURE.replace("12", "40"), FAILURE.replace("/src/a.ts", "/lib/b.ts")];
  lines.push(`anti-thrash off:        ${recommend({}, same)}`); // (1)
  lines.push(`anti-thrash on:         ${recommend({ enabled: true }, same)}`);
  const twice = recommend({ enabled: true, repeatsBeforeEscalate: 2 }, same);
  lines.push(`anti-thrash 2 repeats:  ${twice}`);
  const varied = [FAILURE, "TypeError: fetchRates is not a constructor", FAILURE];
  lines.push(`anti-thrash varied:     ${recommend({ enabled: true }, varied)}`);
  const loose = recommend({ enabled: true, similarityThreshold: 0.5 }, varied);
  lines.push(`anti-thrash threshold:  ${loose}`);

  const techniques = ["read_docs", "ask_human"];
  const route = new RouteController({ deadRouteThreshold: 2, techniques }); // (2)
  const fail = (approachSignature: string) =>
    route.decide({ approachSignature, proven: false, failure: "test_failed" }).kind;
  lines.push(`route: ${[fail("a"), fail("a"), fail("b"), fail("c"), fail("d")].join(" ")}`);

  const explore = new ExplorationController({ deadRouteThreshold: 2 }); // (3)
  const step = (approachId: string, errorDistance: number) => {
    explore.observe({ approachId, proven: errorDistance === 0, errorDistance });
    return explore.decide(approachId).kind;
  };
  const decisions = [step("a", 0.5), step("a", 0.5), step("a", 0.5), step("b", 0.2)];
  lines.push(`explore: ${decisions.join(" ")}`);
  const regress = new ExplorationController({ deadRouteThreshold: 1 });
  regress.observe({ approachId: "a", proven: false, errorDistance: 0.2 });
  regress.observe({ approachId: "a", proven: false, errorDistance: 0.6 });
  const decision = regress.decide("a");
  const restore = decision.kind === "abandon" && decision.restoreBest;
  lines.push(`regressing: ${decision.kind}, restore best ${restore}`);
  const switching = new ExplorationController();
  const alternating = [["a", 0.4], ["b", 0.6], ["a", 0.4], ["b", 0.6]] as const;
  for (const [approachId, errorDistance] of alternating) {
    switching.observe({ approachId, proven: false, errorDistance });
  }
  const damp = switching.decide("b");
  lines.push(`switching routes: ${damp.kind} ${damp.kind === "refine" ? damp.approachId : ""}`);

  const tracker = createToolRepetitionTracker(); // (4)
  const call = { id: "c", name: "read_file", arguments: { path: "notes.md" } };
  const result = { id: "c", name: "read_file", ok: true, content: "same text" };
  const kinds = [1, 2, 3].map(() => tracker.record({ call, result }).notices.map((n) => n.kind));
  lines.push(`same call x3: ${kinds.map((k) => k.join(",") || "-").join(" ")}`);
  tracker.reset("turn-2");
  lines.push(`after reset: ${tracker.snapshot().rollingCallCount} calls in the window`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
