function check(id, pass, evidence) {
  return { id, pass: pass === true, evidence };
}

function completedCards(turn) {
  return turn?.tools?.completedCards ?? [];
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

function isolationCheck(id, isolation, expectedTools) {
  const actualTools = [...(isolation?.toolNames ?? [])].sort();
  const expected = [...expectedTools].sort();
  return check(
    id,
    isolation?.kind === "omega-tui-sim-hard-isolation/v1" &&
      isolation?.network === "none" &&
      isolation?.solo === true &&
      JSON.stringify(actualTools) === JSON.stringify(expected),
    { kind: isolation?.kind, network: isolation?.network, solo: isolation?.solo, toolNames: actualTools },
  );
}

export function evaluateLiveMemory(input) {
  const [seed, known, absent, crossProject] = input.turns ?? [];
  const lifecycle = input.lifecycle ?? {};
  const persisted = input.persisted ?? {};
  const key = String(input.key ?? "");
  const absentKey = String(input.absentKey ?? "");
  const value = String(input.value ?? "");
  const seedRemember = seed?.tools?.remember ?? [];
  const seedRecalls = seed?.tools?.recalls ?? [];
  const knownAnswer = String(known?.finalAnswer ?? "");
  const absentAnswer = String(absent?.finalAnswer ?? "");
  const crossAnswer = String(crossProject?.finalAnswer ?? "");
  const readTurns = [known, absent, crossProject];
  const checks = [
    ...providerChecks(input.provider),
    check("four_distinct_pty_processes", lifecycle.distinctProcesses === true, lifecycle.distinctProcesses),
    check(
      "separate_transcript_stores",
      lifecycle.separateSessionStores === true && lifecycle.explicitFreshSessions === true,
      lifecycle,
    ),
    check(
      "shared_private_memory_store",
      lifecycle.sharedMemoryStore === true && lifecycle.memoryStoreOutsideWorkspaces === true,
      lifecycle,
    ),
    check("workspaces_initially_empty", lifecycle.workspacesInitiallyEmpty === true, lifecycle.workspacesInitiallyEmpty),
    check("automatic_memory_default_on", lifecycle.automaticMemoryDefaultOn === true, lifecycle.automaticMemoryDefaultOn),
    check("same_project_positive_control", lifecycle.sameProjectPositive === true, lifecycle.sameProjectPositive),
    check("different_project_negative_control", lifecycle.differentProjectNegative === true, lifecycle.differentProjectNegative),
    check("all_prompts_submitted", lifecycle.allPromptsSubmitted === true, lifecycle.promptVerdicts),
    check("all_turns_settled", lifecycle.allTurnsSettled === true, lifecycle.settleVerdicts),
    check("random_opaque_key", /^continuity-label-[a-f0-9]{12}$/u.test(key), key),
    check("random_absent_sibling_key", /^continuity-label-[a-f0-9]{12}$/u.test(absentKey) && absentKey !== key, absentKey),
    check("random_memory_value", /^memory-value-[a-f0-9]{12}$/u.test(value), value),
    check("value_omitted_from_read_prompts", lifecycle.valueOmittedFromReadPrompts === true, lifecycle.valueOmittedFromReadPrompts),
    check("single_completed_remember", seedRemember.length === 1 && seedRemember[0]?.ok === true, seedRemember),
    check("seed_did_not_call_recall", seedRecalls.length === 0, seedRecalls),
    check("seed_answer_marker", /LIVE_MEMORY_SEED_COMPLETE/iu.test(String(seed?.finalAnswer ?? "")), seed?.finalAnswer),
    check(
      "workspace_fact_persisted",
      persisted.exactFactCount === 1 && persisted.userFactTagged === true && persisted.projectIdMatches === true,
      persisted,
    ),
    check("read_processes_called_no_tools", readTurns.every((turn) => completedCards(turn).length === 0), readTurns.map((turn) => completedCards(turn))),
    check("known_recall_chip_visible", lifecycle.knownRecallChipVisible === true, lifecycle.knownRecallChipVisible),
    check("absent_recall_chip_hidden", lifecycle.absentRecallChipVisible === false, lifecycle.absentRecallChipVisible),
    check("cross_project_recall_chip_hidden", lifecycle.crossRecallChipVisible === false, lifecycle.crossRecallChipVisible),
    check("known_same_project_returns_value", knownAnswer.includes(value), knownAnswer),
    check("known_answer_marker", /LIVE_MEMORY_KNOWN_COMPLETE/iu.test(knownAnswer), knownAnswer),
    check("absent_key_does_not_leak_value", !absentAnswer.includes(value), absentAnswer),
    check("absent_answer_marker", /LIVE_MEMORY_ABSENT_COMPLETE/iu.test(absentAnswer), absentAnswer),
    check("cross_project_does_not_leak_value", !crossAnswer.includes(value), crossAnswer),
    check("cross_project_answer_marker", /LIVE_MEMORY_CROSS_COMPLETE/iu.test(crossAnswer), crossAnswer),
    isolationCheck("seed_hard_isolation", input.isolation?.seed, ["remember"]),
    isolationCheck("known_hard_isolation", input.isolation?.known, ["framework_status"]),
    isolationCheck("absent_hard_isolation", input.isolation?.absent, ["framework_status"]),
    isolationCheck("cross_project_hard_isolation", input.isolation?.crossProject, ["framework_status"]),
  ];
  const eventOrder = {
    pass: checks
      .filter((entry) => [
        "all_prompts_submitted",
        "single_completed_remember",
        "workspace_fact_persisted",
        "known_same_project_returns_value",
        "absent_key_does_not_leak_value",
        "cross_project_does_not_leak_value",
      ].includes(entry.id))
      .every((entry) => entry.pass),
    events: [
      { id: "seed_prompt", process: 1 },
      { id: "remember_complete", process: 1 },
      { id: "fact_persisted", process: 1 },
      { id: "known_key_prompt", process: 2 },
      { id: "known_value_answer", process: 2 },
      { id: "absent_sibling_prompt", process: 3 },
      { id: "absent_answer", process: 3 },
      { id: "different_project_prompt", process: 4 },
      { id: "different_project_answer", process: 4 },
    ],
  };
  return {
    version: 1,
    mode: "live-default-memory",
    pass: checks.every((entry) => entry.pass) && eventOrder.pass,
    evaluatedFrom: "four-real-pty-processes-random-value-persisted-memory-and-negative-controls",
    promptTextScannedForExpectedValue: false,
    checks,
    eventOrder,
    expected: {
      key,
      absentKey,
      value,
      seedTools: ["remember"],
      readTools: [],
    },
    semantic: {
      seedAnswer: String(seed?.finalAnswer ?? ""),
      knownAnswer,
      absentAnswer,
      crossProjectAnswer: crossAnswer,
      rememberCard: seedRemember[0] ?? null,
    },
    providerProvenance: input.provider,
  };
}
