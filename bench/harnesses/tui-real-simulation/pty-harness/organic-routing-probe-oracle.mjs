function check(id, pass, evidence) {
  return { id, pass: pass === true, evidence };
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

export function answerFileLineReferences(answer) {
  const refs = new Set();
  for (const match of String(answer ?? "").matchAll(/(?:packages|docs|src)\/[A-Za-z0-9_./-]+\.(?:json|md|mjs|ts|tsx)(?::\d+|#L\d+)/gu)) {
    refs.add(match[0]);
  }
  return [...refs];
}

function answerRanksTwoRemedies(answer) {
  if (!/\b(?:best|lower[- ]risk|rank(?:ed|ing)?|priorit(?:y|ize|ise)|remed(?:y|ies))\b/iu.test(answer)) return false;
  const first = answer.search(/\b1[.)]/u);
  const second = answer.search(/\b2[.)]/u);
  return first >= 0 && second > first;
}

export function evaluateLiveOrganicRouting(input) {
  const turn = input.turn;
  const receipt = input.workflowReceipt ?? {};
  const taskTreeReceipts = input.taskTreeReceipts ?? [];
  const lifecycle = input.lifecycle ?? {};
  const isolation = input.isolation ?? {};
  const answer = String(turn?.finalAnswer ?? "");
  const cards = turn?.tools?.completedCards ?? [];
  const mutatingCards = cards.filter((card) => /^✓\s+(?:Delete|Edit|Forge|Shell|Write)\b/iu.test(String(card?.headline ?? "")));
  const fileRefs = answerFileLineReferences(answer);
  const classifierSignals = receipt?.classifier?.signals ?? [];
  const durableNodes = taskTreeReceipts.flatMap((entry) => entry?.receipt?.nodes ?? []);
  const allowedTools = [...(isolation.toolNames ?? [])].sort();
  const expectedTools = [...(input.expectedTools ?? [])].sort();
  const checks = [
    ...providerChecks(input.provider),
    check("prompt_not_route_prescriptive", lifecycle.promptNotRoutePrescriptive === true, lifecycle.promptNotRoutePrescriptive),
    check("no_operator_route_override", lifecycle.noRouteOverride === true, lifecycle.launchArgs),
    check("prompt_submitted", lifecycle.promptSubmitted === true, lifecycle.promptSubmitted),
    check("turn_settled", lifecycle.settled === true, lifecycle.settled),
    check("workspace_unchanged", lifecycle.workspaceStatusUnchanged === true, lifecycle.workspaceStatus),
    check("hard_isolation_active", isolation.kind === "omega-tui-sim-hard-isolation/v1" && isolation.network === "none" && isolation.solo === true, isolation),
    check("read_only_tool_inventory", JSON.stringify(allowedTools) === JSON.stringify(expectedTools), { allowedTools, expectedTools }),
    check("classifier_selected_organism", receipt.routeMode === "organism" && receipt.source === "classifier" && receipt.classifier?.route === "organism", receipt),
    check("classifier_not_operator", receipt.source !== "operator", receipt.source),
    check(
      "structural_signals_recorded",
      classifierSignals.includes("multiple independently verifiable focal areas") &&
        classifierSignals.includes("evidence-backed investigation and synthesis"),
      classifierSignals,
    ),
    check("route_control_applied", receipt.routeControl === true, receipt.routeControl),
    check(
      "task_tree_expected_and_called",
      receipt.execution?.taskTree?.expected === true &&
        receipt.execution?.taskTree?.toolCalled === true &&
        receipt.execution?.taskTree?.toolName === "run_task_tree",
      receipt.execution?.taskTree,
    ),
    check(
      "run_task_tree_visible_in_tui",
      lifecycle.runTaskTreeVisible === true,
      lifecycle.runTaskTreeVisibleEvidence ?? lifecycle.runTaskTreeVisible,
    ),
    check("durable_task_tree_receipt", taskTreeReceipts.length > 0 && durableNodes.length >= 3, taskTreeReceipts),
    check("read_only_plan_respected", durableNodes.length > 0 && durableNodes.every((node) => node?.lane !== "coder"), durableNodes),
    check("no_mutating_tool_cards", mutatingCards.length === 0, mutatingCards.map((card) => card.headline)),
    check("answer_covers_three_focus_areas", /provider/iu.test(answer) && /session/iu.test(answer) && /queue|queued|recovery/iu.test(answer), answer),
    check("answer_has_file_line_evidence", fileRefs.length >= 3, fileRefs),
    check("answer_ranks_remedies", answerRanksTwoRemedies(answer), answer),
    check("answer_marker", /ORGANIC_ROUTING_COMPLETE/iu.test(answer), answer),
  ];
  const eventOrder = {
    pass: checks
      .filter((entry) => [
        "prompt_submitted",
        "classifier_selected_organism",
        "route_control_applied",
        "task_tree_expected_and_called",
        "run_task_tree_visible_in_tui",
        "turn_settled",
      ].includes(entry.id))
      .every((entry) => entry.pass),
    events: [
      { id: "unseen_prompt", source: "user" },
      { id: "classifier_route", source: "durable workflow receipt" },
      { id: "route_control", source: "durable workflow receipt" },
      { id: "run_task_tree", source: "TUI card and durable receipt" },
      { id: "final_answer", source: "TUI" },
    ],
  };
  return {
    version: 1,
    mode: "live-organic-routing",
    pass: checks.every((entry) => entry.pass) && eventOrder.pass,
    evaluatedFrom: "real-pty-user-visible-tool-card-durable-route-and-task-tree-receipts",
    checks,
    eventOrder,
    semantic: {
      finalAnswer: answer,
      fileRefs,
      runTaskTreeVisibleEvidence: lifecycle.runTaskTreeVisibleEvidence ?? null,
    },
    providerProvenance: input.provider,
  };
}
