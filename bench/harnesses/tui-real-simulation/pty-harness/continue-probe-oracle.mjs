function check(id, pass, evidence) {
  return { id, pass: pass === true, evidence };
}

function completedCards(turn, pattern) {
  return (turn?.tools?.completedCards ?? []).filter((card) => pattern.test(String(card?.headline ?? "")));
}

function providerChecks(provider) {
  return [
    check("provider_non_scripted", provider?.scripted === false, provider?.scripted),
    check("provider_codex", provider?.backend === "codex", provider?.backend),
    check("provider_model_recorded", typeof provider?.model === "string" && provider.model.length > 0, provider?.model),
    check(
      "oauth_provenance_verified",
      provider?.auth?.verified === true && provider.auth.vendor === "openai" && provider.auth.mode === "oauth",
      provider?.auth,
    ),
    check("oauth_values_not_printed", provider?.auth?.valuesPrinted === false, provider?.auth?.valuesPrinted),
  ];
}

export function findVisibleResumeMarker(value) {
  return String(value ?? "").match(
    /(?:↺\s*)?resumed\s+session\s+[^\n]+?\s+·\s+\d+\s+turns?\s+restored/iu,
  )?.[0] ?? "";
}

export function evaluateLiveContinue(input) {
  const first = input.turns?.[0];
  const resumed = input.turns?.[1];
  const token = String(input.token ?? "");
  const firstShellCards = completedCards(first, /^✓\s+Shell\b/iu);
  const firstTokenCards = firstShellCards.filter((card) => String(card.text ?? "").includes(token));
  const resumedCards = resumed?.tools?.completedCards ?? [];
  const firstAnswer = String(first?.finalAnswer ?? "");
  const resumedAnswer = String(resumed?.finalAnswer ?? "");
  const lifecycle = input.lifecycle ?? {};
  const checks = [
    ...providerChecks(input.provider),
    check("two_distinct_pty_processes", lifecycle.distinctProcesses === true, lifecycle.distinctProcesses),
    check("distinct_empty_workspaces", lifecycle.distinctWorkspaces === true && lifecycle.workspacesInitiallyEmpty === true, lifecycle),
    check("private_session_store", lifecycle.privateSessionStoreOutsideWorkspaces === true, lifecycle.privateSessionStoreOutsideWorkspaces),
    check("automatic_memory_disabled", lifecycle.automaticMemoryDisabled === true, lifecycle.automaticMemoryDisabled),
    check(
      "separate_empty_resume_memory",
      lifecycle.separateMemoryStores === true && lifecycle.resumedMemoryStoreInitiallyEmpty === true,
      lifecycle,
    ),
    check("first_prompt_submitted", lifecycle.firstPromptSubmitted === true, lifecycle.firstPromptSubmitted),
    check("first_turn_settled", lifecycle.firstSettled === true, lifecycle.firstSettled),
    check("runtime_token_generated", /^continue-[a-z0-9]{6,32}$/u.test(token), token),
    check("token_omitted_from_first_prompt", lifecycle.tokenOmittedFromFirstPrompt === true, lifecycle.tokenOmittedFromFirstPrompt),
    check("single_completed_shell", firstShellCards.length === 1, firstShellCards.map((card) => card.headline)),
    check("token_grounded_in_shell_receipt", firstTokenCards.length === 1, firstTokenCards.map((card) => card.text)),
    check("first_answer_acknowledged_token", firstAnswer.includes(token), firstAnswer),
    check("durable_session_written", lifecycle.sessionStoreWritten === true, lifecycle.sessionStoreWritten),
    check("continue_flag_used", lifecycle.continueFlagUsed === true, lifecycle.continueFlagUsed),
    check("resume_marker_visible", lifecycle.resumeMarkerVisible === true, lifecycle.resumeMarkerText),
    check("second_prompt_submitted", lifecycle.secondPromptSubmitted === true, lifecycle.secondPromptSubmitted),
    check("second_turn_settled", lifecycle.secondSettled === true, lifecycle.secondSettled),
    check("token_omitted_from_second_prompt", lifecycle.tokenOmittedFromSecondPrompt === true, lifecycle.tokenOmittedFromSecondPrompt),
    check("no_second_process_tools", resumedCards.length === 0, resumedCards.map((card) => card.headline)),
    check("resumed_answer_returns_token", resumedAnswer.includes(token), resumedAnswer),
    check("resumed_answer_marker", /LIVE_CONTINUE_COMPLETE/iu.test(resumedAnswer), resumedAnswer),
  ];
  const eventOrder = {
    pass: checks
      .filter((entry) => [
        "first_prompt_submitted",
        "single_completed_shell",
        "first_turn_settled",
        "resume_marker_visible",
        "second_prompt_submitted",
        "second_turn_settled",
      ].includes(entry.id))
      .every((entry) => entry.pass),
    events: [
      { id: "first_prompt", process: 1 },
      { id: "first_shell_complete", process: 1 },
      { id: "first_turn_settled", process: 1 },
      { id: "continue_launch", process: 2 },
      { id: "resume_marker", process: 2 },
      { id: "second_prompt", process: 2 },
      { id: "second_answer", process: 2 },
    ],
  };
  return {
    version: 1,
    mode: "live-continue",
    pass: checks.every((entry) => entry.pass) && eventOrder.pass,
    evaluatedFrom: "two-real-pty-processes-completed-tool-cards-and-visible-resume-marker",
    promptTextScannedForExpectedToken: false,
    checks,
    eventOrder,
    expected: {
      token,
      continueFlag: "--continue",
      automaticMemory: false,
      secondProcessTools: [],
    },
    semantic: {
      firstAnswer,
      resumedAnswer,
      firstShellCard: firstTokenCards[0] ?? null,
    },
    providerProvenance: input.provider,
  };
}
