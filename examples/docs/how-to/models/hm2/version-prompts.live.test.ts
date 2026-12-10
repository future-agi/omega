// Version prompts, live. The first test runs the page's capture, publish and pinned-run commands on
// OpenAI in a temporary directory (needs OPENAI_API_KEY; it bills your account). The second runs
// both versions on a real model with no OpenAI key: the latest version answers in one word, and
// pinning v1 brings back the one-sentence answer.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm2/version-prompts.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyPromptVersionToAgentSpec, runAgent } from "@omega/core";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";

// The commands run in a scratch directory, where a bare `tsx` would not resolve: import it by its URL.
const TSX = import.meta.resolve("tsx");
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { captureCurrent, publishEdit, triage } from "./version-prompts.ts";

test("the page's commands on OpenAI: capture, publish, then run pinned to v1", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-prompts-"));
  const script = join(process.cwd(), "examples/docs/how-to/models/hm2/version-prompts.ts");
  const capture = runCommand("sh", ["-c", `cd "${dir}" && node --import "${TSX}" "${script}" capture`]);
  assert.equal(capture.code, 0, capture.stderr);
  const id = /^v1 (promptv_\w+)/m.exec(capture.stdout)?.[1];
  assert.ok(id);
  assert.equal(runCommand("sh", ["-c", `cd "${dir}" && node --import "${TSX}" "${script}" publish`]).code, 0);
  const pinned = runCommand("sh", ["-c", `cd "${dir}" && PROMPT_VERSION=${id} node --import "${TSX}" "${script}"`]);
  assert.equal(pinned.code, 0, pinned.stderr);
  assert.match(pinned.stdout, new RegExp(`^v1 ${id}: `, "m"));
});

const live = liveModel();

test("on a real model, the latest version answers in one word and pinning v1 rolls it back", { skip: live.skip }, async () => {
  const store = join(mkdtempSync(join(tmpdir(), "omega-prompts-")), "prompts.json");
  const v1 = await captureCurrent(store);
  const v2 = await publishEdit(store);
  const ask = async (version: typeof v1) => {
    const spec = { ...applyPromptVersionToAgentSpec(triage.spec, version), model: live.id! };
    const result = await runAgent({ ...triage, spec }, "I was charged twice this month.", { providers: [live.provider!] });
    return liveText(result.content).trim();
  };
  const latest = await ask(v2);
  const pinned = await ask(v1);
  liveLog(`model: ${live.label}`);
  liveLog(`v2 ${v2.id}: ${latest}`);
  liveLog(`v1 ${v1.id}: ${pinned}`);
  assert.match(latest, /^billing\.?$/i, "v2's template asks for one word");
  assert.ok(pinned.split(/\s+/).length > 3, "v1 answers in a sentence");
});
