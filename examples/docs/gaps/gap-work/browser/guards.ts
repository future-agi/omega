// Two advisories the Playwright browser tools attach to their results: a page state that keeps
// coming back (no progress), and the same URL opened again and again or one site walling the
// agent repeatedly. Both only advise; nothing is blocked.
import {
  BrowserNavigationRepetitionTracker,
  BrowserSemanticProgressTracker
} from "@omega/browser-tools-provider";

export async function main() {
  const progress = new BrowserSemanticProgressTracker();
  const search = "https://shop.example/search?q=lamp";
  const results = { url: search, title: "Results", textPreview: "3 lamps" };
  const empty = { url: `${search}&page=2`, title: "Results", textPreview: "" };
  for (const [step, observation] of [results, empty, results].entries()) {
    const notice = progress.observe(observation); // (1)
    console.log(`snapshot ${step + 1}: ${notice?.status ?? "progress"}`);
  }

  const repetition = new BrowserNavigationRepetitionTracker();
  for (let open = 1; open <= 3; open += 1) {
    const notice = repetition.observeOpen("https://search.example/?q=acme+revenue"); // (2)
    console.log(`open ${open}: ${notice?.status ?? "ok"}`);
  }
  repetition.observeChallenge("https://search.example/?q=bolt");
  const walled = repetition.observeChallenge("https://search.example/?q=cobalt"); // (3)
  console.log(`second wall on ${walled?.subject}: ${walled?.status}`);
  return { walled };
}

if (process.argv[1] === import.meta.filename) await main();
