export function pastedInputReceiptMatches(output, input) {
  const expectedInput = String(input ?? "");
  if (expectedInput.length === 0) return false;
  const receipts = [
    /^[ \t]*\u2502[ \t]*\u203a[ \t]*\[pasted[ \t]+([\d,]+)[ \t]+(chars?|lines?)(?:[ \t]+#\d+)?[ \t]+[\u2014-][ \t]+sent in full\][ \t]*\u258d?[ \t]*\u2502[ \t]*$/gimu,
    /^[ \t]*\u258c[ \t]*you[ \t]*\r?\n[ \t]*\[pasted[ \t]+([\d,]+)[ \t]+(chars?|lines?)(?:[ \t]+#\d+)?[ \t]+[\u2014-][ \t]+sent in full\][ \t]*$/gimu,
  ];
  for (const receipt of receipts) {
    for (const match of String(output ?? "").matchAll(receipt)) {
      const reportedCount = Number(match[1].replace(/,/g, ""));
      const lineInput = expectedInput.replace(/\r?\n$/u, "");
      const expectedCount = match[2].toLowerCase().startsWith("line")
        ? lineInput.split(/\r?\n/).length
        : expectedInput.length;
      if (reportedCount === expectedCount) return true;
    }
  }
  return false;
}

// The TUI composer word-wraps long prompts inside a bordered box, injecting
// │/║ frame glyphs at each wrap that survive whitespace collapse and break a
// contiguous head/tail match. Strip only the per-line leading/trailing frame
// columns so a wrapped multiline prompt reconstructs as contiguous text — never
// prompt characters, so the head+tail guarantee is preserved.
function withoutTuiFrameColumns(text) {
  return String(text ?? "")
    .split("\n")
    .map((line) => line
      .replace(/^[ \t]*[│║][ \t]?/u, "")
      .replace(/[ \t]?[│║][ \t]*$/u, ""))
    .join("\n");
}

export function promptInputEchoMatches(output, input) {
  const text = String(input ?? "");
  if (text.length === 0) return false;
  if (pastedInputReceiptMatches(output, text)) return true;

  const normalizedInput = text.replace(/\s+/g, " ").trim();
  const head = normalizedInput.slice(0, 28);
  const tail = normalizedInput.slice(Math.max(0, normalizedInput.length - 32));
  const rawOutput = String(output ?? "");
  // Check both the raw screen and a frame-stripped one so wrap-injected border
  // glyphs cannot break the match for any caller (run-task, run-convo, ...).
  //
  // And a THIRD projection with every space removed, because the composer wraps MID-WORD and puts
  // its border between the halves:
  //
  //     │ ... include only months wi │
  //     │   th at least some data.▍  │
  //
  // `withoutTuiFrameColumns` removes the border and at most ONE space, but the continuation indent
  // is three, so collapsing whitespace leaves "months wi th" — which never contains "months with".
  // A prompt sitting correctly on screen then reads as "never echoed", and the driver responds by
  // pressing Escape, WIPING the correct text, retrying, wiping again, and abandoning the task.
  // Measured on `toolathlon-excel-data-transformation` (584 chars, multiline): the full prompt is
  // in the capture and the matcher returned false.
  //
  // Squeezing whitespace rejoins the halves. Only the 28/32-char head and tail of the ACTUAL prompt
  // are probed, so this cannot make an unrelated screen look like a match.
  const squeeze = (value) => value.replace(/\s+/g, "");
  const frameStripped = withoutTuiFrameColumns(rawOutput);
  const squeezedOutput = squeeze(frameStripped);
  const squeezedHead = squeeze(head);
  const squeezedTail = squeeze(tail);

  return [rawOutput, frameStripped].some((candidate) => {
    const normalizedOutput = candidate.replace(/\s+/g, " ");
    const hasHead = head.length > 0 && normalizedOutput.includes(head);
    const hasTail = tail.length > 0 && normalizedOutput.includes(tail);
    if (text.includes("\n") || text.length >= 600) return hasHead && hasTail;
    return hasHead || hasTail;
  }) || (() => {
    const hasHead = squeezedHead.length > 0 && squeezedOutput.includes(squeezedHead);
    const hasTail = squeezedTail.length > 0 && squeezedOutput.includes(squeezedTail);
    if (text.includes("\n") || text.length >= 600) return hasHead && hasTail;
    return hasHead || hasTail;
  })();
}

export function promptInputAttemptModes(input, configuredMode = "clipboard") {
  const text = String(input ?? "");
  const pasteInput = text.includes("\n") || text.length >= 600;
  if (!pasteInput) return [undefined, undefined, undefined];
  return configuredMode === "clipboard" ? ["clipboard", "bracketed"] : [configuredMode];
}

export function createPromptSubmissionEvidence(input) {
  const expectedInput = String(input ?? "");
  let sawSubmittedUser = false;
  let sawCompleteInput = false;

  const snapshot = () => ({
    submitEchoed: sawSubmittedUser && sawCompleteInput,
    sawSubmittedUser,
    sawCompleteInput,
  });

  return {
    observe(output) {
      const frame = String(output ?? "");
      sawSubmittedUser ||= /\u258c\s*you\b/i.test(frame);
      sawCompleteInput ||= promptInputEchoMatches(frame, expectedInput);
      return snapshot();
    },
    failureReason() {
      const evidence = snapshot();
      if (evidence.submitEchoed) return null;
      return evidence.sawSubmittedUser ? "prompt-submitted-truncated" : "prompt-submit-echo-missing";
    },
  };
}
