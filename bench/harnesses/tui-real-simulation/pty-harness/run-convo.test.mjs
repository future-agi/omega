import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { selectAssistantOutput } from "./dynamic-followup.mjs";
import { promptInputEchoMatches } from "./pty-input-evidence.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, "run-convo.mjs"), "utf8");

function sourceBetween(start, end) {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt);
  assert.notEqual(startAt, -1, `missing source marker: ${start}`);
  assert.notEqual(endAt, -1, `missing source marker: ${end}`);
  return source.slice(startAt, endAt);
}

function loadFunction(name, snippet, bindings) {
  const names = Object.keys(bindings);
  return Function(...names, `"use strict";\n${snippet}\nreturn ${name};`)(...Object.values(bindings));
}

test("dynamic selection excludes assistant text visible at the previous settled boundary", () => {
  const selectNewAssistantOutput = loadFunction(
    "selectNewAssistantOutput",
    sourceBetween("function selectNewAssistantOutput", "\nfunction generateDynamicPrompt"),
    { Set, selectAssistantOutput },
  );
  const historical = "historical-response-with-longer-padding";
  const current = "current-response";
  const previousTimeline = {
    events: [{ kind: "assistant_output", turn: 1, text: historical }],
  };
  const settledTimeline = {
    events: [
      { kind: "assistant_output", turn: 1, text: historical },
      { kind: "user_prompt", text: "structural-prompt" },
      { kind: "assistant_output", turn: 2, text: current.slice(0, 7) },
      { kind: "assistant_output", turn: 2, text: current },
      { kind: "assistant_output", turn: 2, text: historical },
    ],
  };

  assert.equal(selectAssistantOutput(settledTimeline, 2), historical);
  assert.equal(selectNewAssistantOutput(previousTimeline, settledTimeline, 2), current);
  assert.equal(selectNewAssistantOutput(previousTimeline, {
    events: [{ kind: "assistant_output", turn: 2, text: historical }],
  }, 2), undefined);
});

test("multiline echo matching ignores TUI frame columns between structural lines", () => {
  const promptEchoed = loadFunction(
    "promptEchoed",
    sourceBetween("function withoutTuiFrameColumns", "\nasync function waitForPromptEcho"),
    { promptInputEchoMatches, strip: (value) => value },
  );
  const input = "prefix-one\nsuffix-two";
  const rendered = [
    "\u2502 > prefix-one \u2502",
    "\u2502   suffix-two \u2502",
  ].join("\n");

  // Frame-column stripping now lives in the shared matcher itself, so both the
  // bare matcher and run-convo's wrapper accept a frame-wrapped prompt.
  assert.equal(promptInputEchoMatches(rendered, input), true);
  assert.equal(promptEchoed(rendered, input), true);
});
