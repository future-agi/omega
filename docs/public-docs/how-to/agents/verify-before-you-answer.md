# Verify before you answer
<!-- page: type=how-to status=ready backed-by=examples/docs/gaps/gap-verify/research-answer.ts -->

Make a research agent show two independent sources before its answer is accepted, and grade the final answer against a reference the agent did not see.

## When to use

- **A research answer must rest on two sources,** not one site ([steps](#steps)).
- **You grade answers against a reference** the agent did not see ([Grade against a held-out reference](#grade-against-a-held-out-reference)).
- **A wrong confident answer is costly,** as in support or compliance ([Research assistant](../../tutorials/research-assistant.md)).

<details><summary>Source</summary>

The keyless test runs the real tools, ledger, check and grade with a scripted researcher. The "A real model" command has a key-gated live test: `OMEGA_DOCS_LIVE=1 ANTHROPIC_API_KEY=... node --import tsx --test examples/docs/how-to/agents/ha/verify-before-you-answer.live.test.ts`. It has not been run: no Anthropic key was available.

</details>

## When not to use

- **The answer is a fixed shape your code can check.** Use a contract ([Get typed JSON](../models/get-typed-json.md)).
- **Several agents should check each other.** Use a verified task tree ([Verify a task tree](../multi-agent/verify-a-task-tree.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Verification](../../components/verification.md), and the `adversarialVerify` option on [Organs](../../components/organs.md).
- No key for the check below. A live run needs any vendor's key.

<details><summary>Imports</summary>

<!-- include: examples/docs/gaps/gap-verify/research-answer.ts#L5-L25 -->
```ts
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  assertReferenceIsolated,
  createEvidenceLedger,
  createProviderFromModel,
  createToolRepetitionTracker,
  heldOutGate,
  normalizedExactMatchScorer,
  sourceDiversityGate,
  sourceDiversityRevisionInstruction,
  tool,
  type AdversarialVerifier,
  type RunOutput,
  type RuntimeToolResultHandler
} from "@omega/core";
```

</details>

## Steps

<!-- steps -->
### Give the agent research tools

The tools read a local mirror of two sites. The names matter: the evidence ledger counts a `web_fetch` that succeeds as a source, and a `web_search` as research that opened nothing.

<!-- include: examples/docs/gaps/gap-verify/research-answer.ts#L40-L62 -->
```ts
/** The research tools: search and open pages of a local mirror of two sites. */
export function researchTools(mirror: string) {
  for (const [url, page] of Object.entries(PAGES)) {
    writeFileSync(join(mirror, encodeURIComponent(url)), JSON.stringify(page));
  }
  const webSearch = tool({
    name: "web_search",
    description: "Search the web. Returns candidate pages.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true },
    execute: () =>
      ({ results: Object.entries(PAGES).map(([url, page]) => ({ url, title: page.title })) })
  });
  const webFetch = tool({
    name: "web_fetch",
    description: "Open one page and return its text.",
    inputSchema: { url: "string" },
    annotations: { readOnly: true },
    execute: ({ url }: { url: string }) =>
      ({ url, ...JSON.parse(readFileSync(join(mirror, encodeURIComponent(url)), "utf8")) })
  });
  return { webSearch, webFetch };
}
```

### Record where each fact came from

`onToolResult` sees every tool result of `runtime.run`. Feed each call and result to an evidence ledger, and to a repetition tracker whose notices go back to the model as messages.

<!-- include: examples/docs/gaps/gap-verify/research-answer.ts#L64-L82 -->
```ts
export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  const log: string[] = [];
  const ledger = createEvidenceLedger();
  const tracker = createToolRepetitionTracker();
  const onToolResult: RuntimeToolResultHandler = (result, { call }) => {
    ledger.noteToolCall({ id: call.id, name: call.name, args: call.arguments }); // (1)
    const { id, name, ok, content } = result;
    ledger.noteToolResult({ id, name, ok, content });
    log.push(`tool:     ${call.name} ${JSON.stringify(call.arguments)}`);
    const decision = tracker.record({ call, result }); // (2)
    const notices = decision.notices.map((notice) => {
      log.push(`guard:    ${notice.kind}`);
      const content = `[tool convergence guard] ${notice.modelInstruction}`;
      return { role: "user" as const, content };
    });
    if (decision.action === "finalize") return { action: "finalize", messages: notices }; // (3)
    return notices;
  };
```

<!-- annotations -->
1. The call first, then its result, with the same id.
2. Notices when a call repeats with the same result, or a search finds nothing new.
3. The tracker asks to end the run only after computation on a saved page and eight more retrievals.

### Refuse an answer that rests on one site

A verifier for the completion check: when the answer rests on fewer than two sites, it refutes with the ledger's own instruction, and the agent gets another turn.

<!-- include: examples/docs/gaps/gap-verify/research-answer.ts#L84-L93 -->
```ts
  const twoSources: AdversarialVerifier = {
    verify: async ({ claimedSolution }) => {
      const gate = sourceDiversityGate(ledger, claimedSolution); // (1)
      log.push(`check:    answer ${claimedSolution} rests on ${gate.origins.join(", ")}`);
      const protocol = OMEGA_ADVERSARIAL_VERIFY_PROTOCOL;
      if (!gate.singleSource) return { protocol, verdict: "likely_correct", accept: true };
      const refutation = sourceDiversityRevisionInstruction(gate);
      return { protocol, verdict: "likely_wrong", accept: false, refutation };
    }
  };
```

<!-- annotations -->
1. Pure accounting of what the turn opened; no model call.

### Run the agent

<!-- include: examples/docs/gaps/gap-verify/research-answer.ts#L95-L109 -->
```ts
  const provider = createProviderFromModel(model);
  const { webSearch, webFetch } = researchTools(mirror);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(webSearch).register(webFetch),
    adversarialVerify: { verifier: twoSources, maxRetries: 2 } // (1)
  });
  const researcher = {
    id: "researcher",
    name: "Researcher",
    instructions: "Answer from pages you open with web_fetch. Search first.",
    model: provider.id,
    tools: ["web_search", "web_fetch"]
  };
  const result = await runtime.run(researcher, { input: QUESTION }, { onToolResult });
```

<!-- annotations -->
1. Every final answer goes to the verifier first; two refusals at most, then the run fails.

### Grade against a held-out reference

The reference sits where the agent's tools cannot read, and is loaded only inside the gate.

<!-- include: examples/docs/gaps/gap-verify/research-answer.ts#L111-L118 -->
```ts
  const goldPath = join(mkdtempSync(join(tmpdir(), "grader-")), "gold.txt");
  writeFileSync(goldPath, "2.4");
  assertReferenceIsolated(goldPath, mirror); // (1)
  const graded = await heldOutGate<RunOutput>({ // (2)
    outputOf: (run) => String(run.content),
    source: () => ({ kind: "answer", gold: readFileSync(goldPath, "utf8") }),
    scorer: normalizedExactMatchScorer()
  })(result);
```

<!-- annotations -->
1. Throws if the reference is inside the mirror the tools read.
2. Passes only when the normalized answer equals the reference.
<!-- /steps -->

## Check that it works

<!-- verified-by: examples/docs/gaps/gap-verify/research-answer.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-verify/research-answer-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-verify/research-answer-output.ts -->
```text
tool:     web_search {"query":"Aster X2 maximum payload"}
tool:     web_search {"query":"Aster X2 maximum payload"}
guard:    search_candidate_stagnation
tool:     web_fetch {"url":"https://aster.example/x2"}
check:    answer 2.4 rests on aster.example
tool:     web_fetch {"url":"https://dronereview.example/aster-x2"}
check:    answer 2.4 rests on aster.example, dronereview.example
answer:   2.4 (completion check: verified)
held-out: proven true, normalized output "2.4" == gold "2.4"
```

The second identical search returned nothing new, so the model read the tracker's notice and opened a page. Its first answer rested on one site and was sent back; it opened a second site and answered again. The test also runs a wrong answer taken from two sites: the completion check accepts it, and the held-out grade fails it, because two sources are not proof of a correct answer.

## Variations

<!-- tabs -->
<!-- tab: No API key -->
The command above: a scripted model plays the researcher, and the tools, ledger, tracker, check and grade are real.

<!-- tab: A real model -->
> [!CAUTION]
> This calls a real model and bills your vendor account.

<!-- verified-by: examples/docs/how-to/agents/ha/verify-before-you-answer.live.test.ts -->
```text title="Needs ANTHROPIC_API_KEY: run by the key-gated live test, not by CI"
OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 ANTHROPIC_API_KEY=... \
  node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/gaps/gap-verify/research-answer.ts
```

A real model may open both sites at once, so it is not refused. The ledger and the grade work the same.
<!-- /tabs -->

## If something goes wrong

- [Agent contract blocked: No tool is registered](../../help/troubleshooting/running-agents.md#agent-contract-blocked-tools0-no-tool-is-registered-for-search_docs): register each tool on the `ToolRegistry` the agent's `tools` names.
- [OmegaFinalResponseRequiredError](../../help/troubleshooting/running-agents.md#omegafinalresponserequirederror-the-model-called-a-tool-during-the-required-final-response-turn-3): the model called a tool after the tracker ended the run.

## Related

<!-- cards -->
- [Verification](../../components/verification.md): the held-out gate and the other checks.
- [Verification options](../../components/verification-options.md): the ledger's methods, the gates and the scorers.
- [Stop a stuck loop](stop-a-stuck-loop.md): more guards on the same hook.
- [Organs](../../components/organs.md): the completion check option.
<!-- /cards -->
