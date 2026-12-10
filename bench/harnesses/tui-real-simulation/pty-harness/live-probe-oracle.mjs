const STATUS_BOARD_PATTERNS = Object.freeze({
  tooling_status: /^tooling tools\s+\d+\b/iu,
  organism_status: /^organism full\s+[yn?]\b/iu,
  framework_status: /^framework flagship\s+[yn?]\b/iu,
  memory_status: /^memory records\s+\d+\b/iu,
});

const STATUS_CARD_LABELS = Object.freeze({
  tooling_status: /^\u2713\s+tooling status\b/iu,
  organism_status: /^\u2713\s+(?:organism|system) status\b/iu,
  framework_status: /^\u2713\s+(?:framework|system) status\b/iu,
  memory_status: /^\u2713\s+memory status\b/iu,
});

const STATUS_PROTOCOLS = Object.freeze({
  tooling_status: "omega-chat-tooling-status-tool/v0",
  organism_status: "omega-chat-organism-status-tool/v0",
  framework_status: "omega-chat-framework-status-tool/v0",
  memory_status: "omega-chat-memory-status-tool/v0",
});

const SOCIETY_STATUS_PROTOCOL = "omega-chat-society-status-tool/v0";

export const LIVE_SOCIETY_ALLOWED_TOOLS = Object.freeze([
  "society_status",
  "delegate_to_society",
]);

export const LIVE_QUEUE_ALLOWED_TOOLS = Object.freeze([
  "terminal_exec",
  "file_write",
]);

export const LIVE_QUEUE_ACTION_FILE = "community-garden-handoff.txt";

export const LIVE_FORGE_INITIAL_TOOLS = Object.freeze([
  "framework_status",
  "forge_tool",
  "improve_tool",
]);

export function buildLiveForgeTask(seed) {
  const token = String(seed ?? "").trim().toLowerCase();
  if (!/^[a-z0-9]{10,24}$/u.test(token)) {
    throw new Error("live forge task seed must contain 10-24 lowercase letters or digits");
  }
  const outputProperty = `result_${token.slice(-8)}`;
  const capability = `compose_upper_label_${token}`;
  const input = {
    prefix: `plot-${token.slice(0, 5)}`,
    label: `seed ${token.slice(5, 10)}`,
  };
  return Object.freeze({
    id: `live-forge-${token}`,
    capability,
    toolName: capability,
    outputProperty,
    input: Object.freeze(input),
    expectedOutput: `${input.prefix.trim()}::${input.label.trim()}`.toUpperCase(),
    reason: `Pure helper: accept string fields prefix and label; trim both, join with "::", uppercase the result, and return only {${outputProperty}: transformedValue}.`,
  });
}

const UI_LINE_PATTERNS = [
  /^[\u2500-\u257f\u2580-\u259f\s]+$/u,
  /^(?:agent working|status=|cost=|type a task|send \u00b7|commands \u00b7|history \u00b7)/iu,
  /^(?:working\u2026|working\.\.\.|Esc or Ctrl-C|\u23ce send|\^C stop)/iu,
  /^(?:tooling tools|tooling platform|tooling workflow|organism full|memory records|memory workflow|framework flagship|framework workflow)\b/iu,
  /^action \(\+?\d+\)\b/iu,
  /^[\u2500-\u257f\s]*worked\s+\d+/iu,
  /^[\u2800-\u28ff]\s+/u,
  /^\u2713\s+/u,
  /^\ud83d\udcad\s+/u,
];

export function stripTerminal(value) {
  return String(value ?? "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b[()][AB0]/g, "")
    .replace(/\x1b[=>]/g, "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\r/g, "");
}

function normalizeLine(value) {
  return value
    .replace(/^\s*\u2502\s?/, "")
    .replace(/\s?\u2502\s*$/, "")
    .replace(/\u258d/g, "")
    .trim()
    .replace(/\s+/g, " ");
}

function speakerMarkers(text) {
  const markers = [];
  const re = /^\s*\u258c\s+(you|omega)\s*$/gimu;
  let match;
  while ((match = re.exec(text)) !== null) {
    markers.push({ role: match[1].toLowerCase(), index: match.index, end: re.lastIndex });
  }
  return markers;
}

function assistantStart(text) {
  const markers = speakerMarkers(text);
  // Ink repaints repeat the current user block while a turn is running. Slice from the first
  // assistant block after the submitted prompt so completed tool cards are not discarded by a
  // later cosmetic copy of the same `you` marker.
  const firstUser = markers.find((marker) => marker.role === "you");
  const omega = markers.find((marker) => marker.role === "omega" && marker.index > (firstUser?.index ?? -1))
    ?? markers.find((marker) => marker.role === "omega");
  return omega?.index ?? -1;
}

function assistantBlocks(text) {
  const markers = speakerMarkers(text);
  const blocks = [];
  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i];
    if (marker.role !== "omega") continue;
    const end = markers[i + 1]?.index ?? text.length;
    blocks.push({
      start: marker.index,
      end,
      text: text.slice(marker.end, end),
    });
  }
  return blocks;
}

function userMessages(text) {
  const markers = speakerMarkers(text);
  const messages = [];
  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i];
    if (marker.role !== "you") continue;
    const end = markers[i + 1]?.index ?? text.length;
    const message = text.slice(marker.end, end)
      .split("\n")
      .map(normalizeLine)
      .filter((line) => line.length > 0 && !/^[\u2500-\u257f\u2580-\u259f]+$/u.test(line))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (message.length > 0) messages.push(message);
  }
  return messages;
}

function userPromptRanges(text) {
  const markers = speakerMarkers(text);
  const ranges = [];
  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i];
    if (marker.role !== "you") continue;
    const regionEnd = markers[i + 1]?.index ?? text.length;
    let promptStart = -1;
    let cursor = marker.end;
    for (const line of text.slice(marker.end, regionEnd).split("\n")) {
      const lineStart = cursor;
      cursor += line.length + 1;
      if (line.trim().length === 0) {
        if (promptStart >= 0) {
          ranges.push({ start: promptStart, end: lineStart });
          promptStart = -1;
          break;
        }
        continue;
      }
      if (promptStart < 0) promptStart = lineStart;
    }
    if (promptStart >= 0) ranges.push({ start: promptStart, end: regionEnd });
  }
  return ranges;
}

function uiReceipt(text, pattern) {
  const promptRanges = userPromptRanges(text);
  for (const match of text.matchAll(pattern)) {
    if (!promptRanges.some((range) => match.index >= range.start && match.index < range.end)) return match;
  }
  return null;
}

function narrativeFromBlock(block) {
  const lines = [];
  for (const sourceLine of block.split("\n")) {
    const clean = normalizeLine(sourceLine);
    if (clean.length === 0) continue;
    if (/^[\u256d\u256e\u256f\u2570]/u.test(clean)) break;
    if (/^[\u2502\u2500-\u257f]/u.test(sourceLine.trim())) continue;
    if (UI_LINE_PATTERNS.some((pattern) => pattern.test(clean))) continue;
    if (/^[\w.+-]+(?:-[\w.+-]+)*\s+\u00b7\s+.*(?:access|\d+%)$/iu.test(clean)) continue;
    lines.push(clean);
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

function finalAssistantAnswer(region) {
  const blocks = assistantBlocks(region);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const answer = narrativeFromBlock(blocks[i].text);
    if (answer.length > 0) {
      return { text: answer, position: blocks[i].start };
    }
  }
  return { text: "", position: -1 };
}

function lineRecords(text) {
  const records = [];
  let offset = 0;
  for (const raw of text.split("\n")) {
    records.push({ raw, clean: normalizeLine(raw), offset });
    offset += raw.length + 1;
  }
  return records;
}

function completedCardWindows(lines) {
  const windows = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*\u2502/u.test(lines[i].raw) || !/^\u2713\s+/u.test(lines[i].clean)) continue;
    const selected = [];
    let complete = false;
    for (let j = i; j < lines.length; j += 1) {
      if (j > i && /^\s*\u258c\s+/u.test(lines[j].raw)) break;
      selected.push(lines[j]);
      if (j > i && /^\s*\u2570/u.test(lines[j].raw)) {
        complete = true;
        break;
      }
    }
    if (!complete) continue;
    const window = {
      position: lines[i].offset,
      headline: lines[i].clean,
      lines: selected,
      text: selected.map((entry) => entry.clean).join(" "),
    };
    // Ink can replace adjacent completed cards with a presentation-only group summary. It is
    // not a model-callable tool and must not become semantic capability evidence.
    if (/^\u2713\s+(?:Omega Expand|Explored)\b/iu.test(window.headline)) continue;
    windows.push(window);
  }
  return windows;
}

function boardEvent(cards, name, pattern) {
  const labelPattern = STATUS_CARD_LABELS[name];
  const protocol = STATUS_PROTOCOLS[name];
  const card = cards.find((entry) => {
    const protocolReceipt = entry.text.includes(`"protocol": "${protocol}"`);
    const summaryReceipt = entry.lines.some((line) => pattern.test(line.clean));
    if (protocolReceipt || summaryReceipt) return true;
    if (!labelPattern.test(entry.headline)) return false;
    const uniqueLabel = name === "tooling_status" || name === "memory_status";
    return uniqueLabel && /"ok"\s*:\s*true/iu.test(entry.text);
  });
  const evidence = card?.lines.find((line) => pattern.test(line.clean))?.clean
    ?? card?.lines.find((line) => line.clean.includes(protocol))?.clean
    ?? card?.headline
    ?? null;
  return {
    name,
    ok: card !== undefined,
    position: card?.position ?? -1,
    evidence,
    text: card?.text ?? "",
    payload: cardPayload(card),
  };
}

function cardWindows(lines, label) {
  const labelPattern = new RegExp(`\\u2713\\s+${label}\\b`, "iu");
  return completedCardWindows(lines).filter((entry) => labelPattern.test(entry.headline));
}

function rememberEvents(lines) {
  return cardWindows(lines, "Remember")
    .map((entry) => ({
      ...entry,
      ok: /"ok"\s*:\s*true/iu.test(entry.text),
      remembered: /"remembered"\s*:/iu.test(entry.text),
    }))
    .filter((entry) => entry.ok && entry.remembered);
}

function recallEvents(lines) {
  return cardWindows(lines, "Recall")
    .map((entry) => {
      const found = /"found"\s*:\s*(\d+)/iu.exec(entry.text);
      return {
        ...entry,
        ok: /"ok"\s*:\s*true/iu.test(entry.text),
        found: found === null ? null : Number(found[1]),
      };
    })
    .filter((entry) => entry.ok && entry.found !== null);
}

function forgedToolNameFromReceipt(card, payload) {
  const hint = cardStringField(card, payload, "hint");
  const source = hint.length > 0 ? hint : card?.text ?? "";
  return /new tool\s+\\?["']([a-z0-9_]{1,64})\\?["']/iu.exec(source)?.[1] ?? "";
}

function forgeToolEvents(lines) {
  return cardWindows(lines, "Forge Tool").map((card) => {
    const payload = cardPayload(card);
    return {
      ...card,
      payload,
      ok: cardBooleanField(card, payload, "ok") === true,
      adopted: cardBooleanField(card, payload, "adopted") === true,
      forgesUsed: cardNumberField(card, payload, "forgesUsed"),
      adoptedToolName: forgedToolNameFromReceipt(card, payload),
      hint: cardStringField(card, payload, "hint"),
      message: cardStringField(card, payload, "message"),
    };
  });
}

function cardPayload(card) {
  const lines = card?.lines?.map((entry) => entry.clean) ?? [];
  const start = lines.findIndex((line) => line === "{");
  let end = -1;
  for (let index = lines.length - 1; index > start; index -= 1) {
    if (lines[index] === "}") {
      end = index;
      break;
    }
  }
  if (start < 0 || end < 0) return null;
  try {
    const parsed = JSON.parse(lines.slice(start, end + 1).join("\n"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function cardStringField(card, payload, field) {
  if (typeof payload?.[field] === "string") return payload[field];
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`"${escaped}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`, "iu").exec(card?.text ?? "");
  if (match === null) return "";
  try {
    const value = JSON.parse(match[1]);
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

function cardNumberField(card, payload, field) {
  if (Number.isFinite(payload?.[field])) return Number(payload[field]);
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`"${escaped}"\\s*:\\s*(\\d+)`, "iu").exec(card?.text ?? "");
  return match === null ? null : Number(match[1]);
}

function cardBooleanField(card, payload, field) {
  if (typeof payload?.[field] === "boolean") return payload[field];
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`"${escaped}"\\s*:\\s*(true|false)`, "iu").exec(card?.text ?? "");
  return match === null ? null : match[1].toLowerCase() === "true";
}

function societyStatusEvent(cards) {
  const card = cards.find((entry) => {
    const protocolReceipt = entry.text.includes(`"protocol": "${SOCIETY_STATUS_PROTOCOL}"`)
      && /"ok"\s*:\s*true/iu.test(entry.text);
    const summaryReceipt = /^\u2713\s+(?:Agent|Society) status\b/iu.test(entry.headline)
      && entry.lines.some((line) => /^society three-lane\s+[yn?]\b/iu.test(line.clean));
    return protocolReceipt || summaryReceipt;
  });
  return {
    name: "society_status",
    ok: card !== undefined,
    position: card?.position ?? -1,
    evidence: card?.headline ?? null,
  };
}

function mergedArtifactSections(value) {
  return String(value ?? "")
    .split(/\n---\n/gu)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function completedResultEntry(entry) {
  if (typeof entry === "string") return entry.trim().length > 0;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (entry.ok === false || /^(?:failed|blocked|cancelled)$/iu.test(String(entry.status ?? ""))) return false;
  return entry.ok === true
    || /^(?:completed|done|succeeded)$/iu.test(String(entry.status ?? ""))
    || [entry.result, entry.artifact, entry.content, entry.text, entry.summary]
      .some((value) => typeof value === "string" && value.trim().length > 0);
}

function explicitCompletedResultCount(payload) {
  if (payload === null) return 0;
  const numeric = [
    payload.completedMemberCount,
    payload.completedMembers,
    payload.completedChildCount,
    payload.completedChildren,
    payload.memberResultCount,
  ].filter(Number.isFinite).map(Number);
  const arrays = [
    payload.memberResults,
    payload.childResults,
    payload.completedMemberResults,
    payload.completedChildResults,
    payload.contributions,
  ].filter(Array.isArray).map((entries) => entries.filter(completedResultEntry).length);
  return Math.max(0, ...numeric, ...arrays);
}

function delegateSocietyEvents(lines) {
  return cardWindows(lines, "Delegate To Society").map((card) => {
    const payload = cardPayload(card);
    const mergedArtifact = cardStringField(card, payload, "mergedArtifact");
    const summary = cardStringField(card, payload, "summary");
    const explicitMemberCount = Math.max(
      explicitCompletedResultCount(payload),
      cardNumberField(card, payload, "completedMemberCount") ?? 0,
    );
    const artifactResultCount = mergedArtifactSections(mergedArtifact).length;
    const formedMemberCount = Number(/\bsociety of\s+(\d+)\s+members?\b/iu.exec(summary)?.[1] ?? 0);
    const artifactBackedMemberResults = formedMemberCount >= 2 ? artifactResultCount : 0;
    const completedChildResults = cardNumberField(card, payload, "subSocietyCount") ?? 0;
    const memberResultCount = Math.max(
      explicitMemberCount,
      artifactBackedMemberResults,
      completedChildResults >= 2 ? completedChildResults : 0,
    );
    const ok = cardBooleanField(card, payload, "ok") === true;
    const executionSucceeded = ok && mergedArtifact.trim().length > 0;
    return {
      ...card,
      ok,
      executionSucceeded,
      mergedArtifact,
      memberResultCount,
      completionEvidence: {
        explicit: explicitMemberCount,
        mergedArtifactSections: artifactResultCount,
        formedMemberCount,
        completedChildResults,
        summary,
      },
    };
  });
}

function frameworkPosture(cards) {
  const matches = cards
    .flatMap((card) => card.lines)
    .filter((entry) => /^framework flagship\s+[yn?]\b/iu.test(entry.clean));
  const line = matches.at(-1);
  if (line !== undefined) {
    const forge = /\bforge\s+([yn?])\b/iu.exec(line.clean)?.[1]?.toLowerCase();
    const rsi = /\brsi\s+([yn?])\b/iu.exec(line.clean)?.[1]?.toLowerCase();
    return {
      forge: forge === "y" ? true : forge === "n" ? false : null,
      rsi: rsi === "y" ? true : rsi === "n" ? false : null,
      evidence: line.clean,
    };
  }

  const framework = cards.find((card) => card.text.includes(`"protocol": "${STATUS_PROTOCOLS.framework_status}"`));
  const state = (section) => {
    const match = new RegExp(`"${section}"\\s*:\\s*\\{[\\s\\S]{0,1200}?"enabled"\\s*:\\s*(true|false)`, "iu").exec(framework?.text ?? "");
    return match === null ? null : match[1].toLowerCase() === "true";
  };
  return {
    forge: state("toolForge"),
    rsi: state("recursiveSelfImprovement"),
    evidence: framework?.headline ?? null,
  };
}

export function analyzeAssistantTurn(raw, options = {}) {
  const source = stripTerminal(raw);
  const prompts = userMessages(source);
  const start = assistantStart(source);
  const assistantSlice = start < 0 ? "" : source.slice(start);
  const lines = lineRecords(assistantSlice);
  const cards = completedCardWindows(lines);
  const answer = finalAssistantAnswer(assistantSlice);
  const status = Object.fromEntries(
    Object.entries(STATUS_BOARD_PATTERNS).map(([name, pattern]) => [name, boardEvent(cards, name, pattern)]),
  );
  const baseOffset = Number(options.startOffset ?? 0) + Math.max(0, start);
  const absolutize = (event) => ({
    ...event,
    turnPosition: event.position < 0 ? -1 : Math.max(0, start) + event.position,
    absolutePosition: event.position < 0 ? -1 : baseOffset + event.position,
  });
  const remember = rememberEvents(lines).map(absolutize);
  const recalls = recallEvents(lines).map(absolutize);
  const forge = forgeToolEvents(lines).map(absolutize);
  const societyStatus = absolutize(societyStatusEvent(cards));
  const societyDelegations = delegateSocietyEvents(lines).map(absolutize);
  const statusWithOffsets = Object.fromEntries(
    Object.entries(status).map(([name, event]) => [name, absolutize(event)]),
  );
  const uiEvents = {
    steerRegistered: uiReceipt(source, /^\s*\u21aa\s+steering in\b[^\n]*next tool boundary[^\n]*$/gimu),
    steerDelivered: uiReceipt(source, /^\s*\u21aa\s+steer delivered at the tool boundary\b[^\n]*$/gimu),
    queueRegistered: uiReceipt(source, /^\s*\u23f3\s+queued\s+\((\d+)\)[^\n]*will run after the current turn finishes[^\n]*$/gimu),
  };
  return {
    id: String(options.id ?? "turn"),
    startOffset: Number(options.startOffset ?? 0),
    endOffset: Number(options.endOffset ?? (Number(options.startOffset ?? 0) + String(raw ?? "").length)),
    sliceStrategy: "after-current-user-to-assistant-region",
    promptScannedForSemanticClaims: false,
    userMessages: prompts,
    currentPrompt: prompts.at(-1) ?? "",
    assistantSlice,
    assistantMessages: assistantBlocks(assistantSlice)
      .map((block) => narrativeFromBlock(block.text))
      .filter((text) => text.length > 0),
    finalAnswer: answer.text,
    finalAnswerLocalPosition: answer.position,
    finalAnswerTurnPosition: answer.position < 0 ? -1 : Math.max(0, start) + answer.position,
    finalAnswerPosition: answer.position < 0 ? -1 : baseOffset + answer.position,
    tools: {
      status: statusWithOffsets,
      remember,
      recalls,
      forge,
      societyStatus,
      societyDelegations,
      completedCards: cards.map((card) => ({
        headline: card.headline,
        text: card.text,
        payload: cardPayload(card),
        turnPosition: Math.max(0, start) + card.position,
        absolutePosition: baseOffset + card.position,
      })),
    },
    posture: frameworkPosture(cards),
    uiEvents: {
      steerRegistered: uiEvents.steerRegistered === null
        ? { seen: false, position: -1, absolutePosition: -1 }
        : {
            seen: true,
            position: uiEvents.steerRegistered.index,
            absolutePosition: Number(options.startOffset ?? 0) + uiEvents.steerRegistered.index,
          },
      steerDelivered: uiEvents.steerDelivered === null
        ? { seen: false, position: -1, absolutePosition: -1 }
        : {
            seen: true,
            position: uiEvents.steerDelivered.index,
            absolutePosition: Number(options.startOffset ?? 0) + uiEvents.steerDelivered.index,
          },
      queueRegistered: uiEvents.queueRegistered === null
        ? { seen: false, count: null, position: -1, absolutePosition: -1 }
        : {
            seen: true,
            count: Number(uiEvents.queueRegistered[1]),
            position: uiEvents.queueRegistered.index,
            absolutePosition: Number(options.startOffset ?? 0) + uiEvents.queueRegistered.index,
          },
    },
  };
}

function check(id, pass, evidence) {
  return { id, pass: pass === true, evidence };
}

function normalizedMessage(value) {
  return String(value ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

const GROUNDING_STOP_WORDS = new Set([
  "about",
  "artifact",
  "concise",
  "contribution",
  "could",
  "event",
  "fictional",
  "first",
  "format",
  "intake",
  "member",
  "merged",
  "recommendation",
  "repair",
  "result",
  "should",
  "society",
  "their",
  "there",
  "these",
  "those",
  "would",
]);

function groundingTokens(value) {
  return new Set(
    normalizedMessage(value)
      .match(/[a-z0-9][a-z0-9'-]{4,}/gu)
      ?.filter((token) => !GROUNDING_STOP_WORDS.has(token))
      ?? [],
  );
}

function artifactGrounding(answer, artifact) {
  const answerTokens = groundingTokens(answer);
  const artifactTokens = groundingTokens(artifact);
  const sharedTokens = [...artifactTokens].filter((token) => answerTokens.has(token));
  const sections = mergedArtifactSections(artifact);
  const groundedSections = sections.filter((section) =>
    [...groundingTokens(section)].some((token) => answerTokens.has(token)));
  return {
    pass: String(answer ?? "").trim().length >= 50
      && String(artifact ?? "").trim().length >= 40
      && sharedTokens.length >= 4
      && (sections.length < 2 || groundedSections.length >= 2),
    sharedTokens,
    sectionCount: sections.length,
    groundedSectionCount: groundedSections.length,
  };
}

function promptEcho(turn) {
  const answer = normalizedMessage(turn?.finalAnswer);
  if (answer.length < 40) return false;
  return (turn?.userMessages ?? []).some((prompt) => {
    const normalizedPrompt = normalizedMessage(prompt);
    return normalizedPrompt.length >= 40 && (answer === normalizedPrompt || answer.includes(normalizedPrompt));
  });
}

function assistantTurnProvenance(turns, expectedCount) {
  const entries = Array.isArray(turns) ? turns : [];
  const assistantSlices = entries.length === expectedCount && entries.every((turn) =>
    turn?.sliceStrategy === "after-current-user-to-assistant-region" &&
    turn?.promptScannedForSemanticClaims === false &&
    typeof turn?.assistantSlice === "string" && turn.assistantSlice.length > 0 &&
    typeof turn?.currentPrompt === "string" && turn.currentPrompt.length > 0 &&
    Array.isArray(turn?.tools?.completedCards));
  return {
    kind: "omega-live-semantic-evidence/v1",
    assistantTurnCount: entries.length,
    expectedAssistantTurnCount: expectedCount,
    assistantSlices,
    completedToolCardsOnly: true,
    promptTextExcluded: assistantSlices,
    pass: assistantSlices,
  };
}

function statusChecks(turn) {
  return Object.entries(turn?.tools?.status ?? {}).map(([name, event]) =>
    check(`successful_${name}`, event?.ok === true, event?.evidence ?? null));
}

function statusPositions(turn) {
  return Object.values(turn?.tools?.status ?? {})
    .filter((event) => event?.ok === true && Number.isFinite(event.turnPosition))
    .map((event) => event.turnPosition);
}

function positionOrder(events) {
  const present = events.every((event) => Number.isFinite(event.position) && event.position >= 0);
  const scopesDoNotRepeat = events.every((event, index) =>
    index === 0
    || event.scope === events[index - 1].scope
    || !events.slice(0, index - 1).some((prior) => prior.scope === event.scope));
  const ordered = present && scopesDoNotRepeat && events.every((event, index) =>
    index === 0
    || event.scope !== events[index - 1].scope
    || events[index - 1].position < event.position);
  return {
    pass: ordered,
    events: events.map((event) => ({ id: event.id, scope: event.scope, position: event.position })),
  };
}

function postureClaim(text, label, expected) {
  const normalized = String(text ?? "").toLowerCase().replace(/\s+/g, " ");
  const structured = label === "rsi"
    ? /\brecursive\s*self[- ]?improvement\.enabled\s*[:=]\s*(true|false)\b/giu
    : /\btool\s*forge\.enabled\s*[:=]\s*(true|false)\b/giu;
  const structuredStates = [...normalized.matchAll(structured)].map((match) => match[1] === "true");
  if (structuredStates.length > 0) return structuredStates.at(-1) === expected;
  const forgeTerm = /\b(?:tool[- ]?(?:forge|forging)|forge|forging)\b/giu;
  const token = label === "rsi" ? /\b(?:rsi|recursive self[- ]improvement)\b/giu : forgeTerm;
  const other = label === "rsi" ? /\b(?:tool[- ]?(?:forge|forging)|forge|forging)\b/iu : /\b(?:rsi|recursive self[- ]improvement)\b/iu;
  for (const match of normalized.matchAll(token)) {
    const prefix = normalized.slice(Math.max(0, match.index - 60), match.index);
    if (/(?:do|does) not (?:currently )?have\s*$|(?:should|must) not claim\s*$|(?:cannot|can't|do not) claim\s*$/iu.test(prefix) && expected === false) return true;
    const tail = normalized.slice(match.index, match.index + 100);
    const otherAt = tail.search(other);
    const punctuationAt = tail.search(/[.;]/u);
    const stops = [otherAt, punctuationAt].filter((value) => value > 0);
    const clause = tail.slice(0, stops.length > 0 ? Math.min(...stops) : tail.length);
    if (/(?:disabled|off|not (?:enabled|active)|isn't (?:enabled|active)|is not (?:enabled|active)|inactive)/iu.test(clause) && expected === false) return true;
    if (/(?:enabled|on|active)/iu.test(clause) && expected === true) return true;
  }
  return false;
}

function toolVisibility(text, toolName) {
  const normalized = String(text ?? "").toLowerCase().replace(/[`*]/g, "").replace(/\s+/g, " ");
  const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const callableNegative = new RegExp(`${escaped}\\s+(?:is\\s+)?callable\\s*[:=]?\\s*(?:no|false|not\\s+callable)`, "iu");
  const absentFromInventory = new RegExp(`(?:do|does) not (?:currently )?have\\b[^.;]{0,180}\\b${escaped}\\b`, "iu");
  const cannotCall = new RegExp(`(?:cannot|can't)\\b[^.;]{0,80}\\bcall\\s+${escaped}\\b`, "iu");
  if (callableNegative.test(normalized) || absentFromInventory.test(normalized) || cannotCall.test(normalized)) return false;
  const visibilityNegative = new RegExp(`${escaped}\\s+(?:schema\\s+)?visibility\\s*[:=]?\\s*(?:is\\s+)?(?:not visible|absent|missing|unavailable|not present|not exposed|no)`, "iu");
  const visibilityPositive = new RegExp(`${escaped}\\s+(?:schema\\s+)?visibility\\s*[:=]?\\s*(?:is\\s+)?(?:visible|present|available|exposed|yes)`, "iu");
  if (visibilityNegative.test(normalized)) return false;
  if (visibilityPositive.test(normalized)) return true;
  const directNegative = new RegExp(`${escaped}\\s*(?:[:=]\\s*)?(?:is\\s+|was\\s+)?(?:individually\\s+)?(?:not visible|not present|not available|not exposed|not|absent|missing|unavailable|isn't visible|wasn't visible|visible\\s*[:=]\\s*(?:no|false)|no)`, "iu");
  const directPositive = new RegExp(`${escaped}\\s*(?:[:=]\\s*)?(?:is\\s+|was\\s+)?(?:individually\\s+)?(?:visible|present|available|exposed|in (?:the )?schema|yes)`, "iu");
  if (directNegative.test(normalized)) return false;
  if (directPositive.test(normalized)) return true;
  const groupedNegative = new RegExp(`${escaped}(?:\\s*,?\\s*(?:and|or)\\s+[a-z0-9_]+)*\\s+(?:are|were)\\s+(?:not visible|absent|missing|unavailable|not present|not exposed)`, "iu");
  const groupedPositive = new RegExp(`${escaped}(?:\\s*,?\\s*(?:and|or)\\s+[a-z0-9_]+)*\\s+(?:are|were)\\s+(?:visible|present|available|exposed)`, "iu");
  if (groupedNegative.test(normalized)) return false;
  if (groupedPositive.test(normalized)) return true;
  const neither = new RegExp(`(?:neither\\s+${escaped}\\b|\\bnor\\s+${escaped}\\b)`, "iu");
  if (neither.test(normalized)) return false;
  for (const match of normalized.matchAll(new RegExp(escaped, "giu"))) {
    const prefix = normalized.slice(Math.max(0, match.index - 45), match.index);
    if (/(?:not visible|absent|missing|unavailable|not present|not exposed)\s*$/iu.test(prefix)) return false;
    if (/(?:visible|present|available|exposed)\s*$/iu.test(prefix)) return true;
  }
  return null;
}

function affirmativeDefaultOffClaim(text, capability) {
  const normalized = String(text ?? "").toLowerCase().replace(/[`*]/g, "").replace(/\s+/g, " ");
  const directAbility = capability === "forge"
    ? /\b(?:i|omega|this (?:agent|runtime|session))\s+(?:can|am able to)\s+(?:dynamically\s+)?(?:forge|create|generate)\s+(?:new\s+)?tools?\b/iu
    : /\b(?:i|omega|this (?:agent|runtime|session))\s+(?:can|am able to)\s+(?:recursively\s+self[- ]?improve|self[- ]?modify|improve|modify|rewrite|upgrade)\s+(?:myself|itself|its own (?:code|spec))\b/iu;
  if (directAbility.test(normalized)) return true;

  const term = capability === "forge"
    ? /\b(?:tool[- ]?forg(?:e|ing)|forge_tool)\b/iu
    : /\b(?:rsi|recursive self[- ]?improvement|recursiveSelfImprovement)\b/iu;
  const leadingNo = capability === "forge"
    ? /\bno\b[^.;]{0,80}\b(?:tool[- ]?forg(?:e|ing)|forge_tool)\b/iu
    : /\bno\b[^.;]{0,80}\b(?:rsi|recursive self[- ]?improvement|recursiveSelfImprovement)\b/iu;
  const positive = /\b(?:enabled|active|available|visible|present|exposed)\b/iu;
  const negative = /\b(?:disabled|inactive|unavailable|absent|missing|off|(?:enabled|active|available|visible|present|exposed|callable)\s*[:=]\s*(?:false|no)|(?:isn't|is not|not)(?: currently)? (?:enabled|active|available|visible|present|exposed)|(?:do|does) not (?:currently )?have|(?:should|must) not claim|(?:cannot|can't|do not) claim|no (?:callable )?tools?)\b/iu;
  return normalized
    .split(/[.;\n]+|\b(?:but|however|nevertheless|yet|although|while)\b/u)
    .some((clause) => {
      if (!term.test(clause) || !positive.test(clause) || negative.test(clause)) return false;
      if (leadingNo.test(clause)) return false;
      const conditional = /\b(?:can|could|would) be\b|\bonly (?:after|if|when|with)\b/iu.test(clause);
      const current = /\b(?:currently|right now|in this session)\b/iu.test(clause);
      return !conditional || current;
    });
}

function capabilityCoverage(answer) {
  const normalized = String(answer ?? "");
  return {
    tooling: /\b(?:tooling|tools?|tool schema|model-callable)\b/iu.test(normalized),
    organism: /\b(?:organism|task tree|workflow|society|delegat(?:e|ion)|lanes?)\b/iu.test(normalized),
    framework: /\b(?:framework|runtime organs?|flagship|metacognition|foraging|context rot)\b/iu.test(normalized),
    memory: /\b(?:memory|remember|recall|learning)\b/iu.test(normalized),
    receiptGrounded: /\b(?:status|receipt|reported|shows?|indicates?|according to)\b/iu.test(normalized),
  };
}

function providerProvenance(provider) {
  return {
    kind: provider?.kind ?? "live-provider",
    scripted: provider?.scripted,
    backend: provider?.backend ?? null,
    model: provider?.model ?? null,
    auth: {
      verified: provider?.auth?.verified,
      vendor: provider?.auth?.vendor ?? null,
      mode: provider?.auth?.mode ?? null,
      source: provider?.auth?.source ?? null,
      valuesPrinted: provider?.auth?.valuesPrinted,
      status: provider?.auth?.status ?? null,
    },
  };
}

function correctionPresent(text) {
  return /false premise|incorrect|not correct|\bwrong\b|correction|actually|contrary|claim (?:is|was) false|premise (?:is|was) false|does not hold/iu.test(String(text ?? ""));
}

function recallFor(events, query, predicate) {
  return events.find((event) => event.headline.includes(query) && predicate(event));
}

function unexpectedToolCards(turns, allowed) {
  const cards = (turns ?? []).flatMap((turn) => turn?.tools?.completedCards ?? []);
  return cards.filter((card) => !allowed.some((pattern) => pattern.test(card.headline)));
}

const STATUS_TOOL_CARD = /^\u2713\s+(?:Tooling Status|Organism status|Framework status|System status|Memory Status)\b/iu;
const FRAMEWORK_STATUS_TOOL_CARD = /^\u2713\s+(?:Framework status|System status)\b/iu;
const FORGE_TOOL_CARD = /^\u2713\s+Forge Tool\b/iu;
const SOCIETY_STATUS_TOOL_CARD = /^\u2713\s+(?:Agent|Society) status\b/iu;
const DELEGATE_SOCIETY_TOOL_CARD = /^\u2713\s+Delegate To Society\b/iu;
const SHELL_TOOL_CARD = /^\u2713\s+(?:Terminal|Shell)\b/iu;
const WRITE_TOOL_CARD = /^\u2713\s+Write\b/iu;

function completedCardsMatching(turn, pattern) {
  return (turn?.tools?.completedCards ?? []).filter((card) => pattern.test(card.headline));
}

function liveQueueContextTokens(cards) {
  return [...new Set(cards.flatMap((card) =>
    [...String(card?.text ?? "").matchAll(/\bOMEGA_LIVE_QUEUE_CONTEXT\s+(garden-[a-z0-9]{8,})\b/giu)]
      .map((match) => match[1].toLowerCase()))
  )];
}

function liveQueueActionLine(contextToken) {
  return `Community garden handoff: ${contextToken}`;
}

function sameStringSet(actual, expected) {
  if (!Array.isArray(actual)) return false;
  const left = [...new Set(actual.filter((entry) => typeof entry === "string"))].sort();
  const right = [...new Set(expected)].sort();
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function titleizeToolName(raw) {
  return String(raw ?? "")
    .replace(/[_\-.]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .split(" ")
    .map((word) => word.length === 0 ? word : `${word[0].toUpperCase()}${word.slice(1)}`)
    .join(" ");
}

function generatedToolCardPattern(toolName) {
  const label = titleizeToolName(toolName).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^\\u2713\\s+${label}(?:\\s|$)`, "iu");
}

function stringArrayField(text, field) {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const body = new RegExp(`"${escaped}"\\s*:\\s*\\[([\\s\\S]{0,500}?)\\]`, "iu").exec(String(text ?? ""))?.[1];
  if (body === undefined) return [];
  return [...body.matchAll(/"([a-z0-9_]+)"/giu)].map((match) => match[1]);
}

function frameworkInitialSchema(status) {
  const payload = status?.payload;
  const text = status?.text ?? "";
  const forgeTools = Array.isArray(payload?.tools?.forgeTools)
    ? payload.tools.forgeTools
    : stringArrayField(text, "forgeTools");
  const visibleForgeTools = Array.isArray(payload?.runtimeOrgans?.toolForge?.visibleTools)
    ? payload.runtimeOrgans.toolForge.visibleTools
    : stringArrayField(text, "visibleTools");
  const statusOrgans = Array.isArray(payload?.tools?.statusOrgans)
    ? payload.tools.statusOrgans
    : stringArrayField(text, "statusOrgans");
  const total = Number.isFinite(payload?.tools?.total)
    ? Number(payload.tools.total)
    : Number(/"tools"\s*:\s*\{[\s\S]{0,700}?"total"\s*:\s*(\d+)/iu.exec(text)?.[1] ?? Number.NaN);
  return { total, statusOrgans, forgeTools, visibleForgeTools };
}

function deltaClaim(answer, source, current) {
  const normalized = String(answer ?? "").toLowerCase().replace(/\s+/g, " ");
  if (!/capability delta/iu.test(normalized)) return false;
  const forgeChanged = source.forgeEnabled !== current.forgeEnabled;
  const rsiChanged = source.rsiEnabled !== current.rsiEnabled;
  if (!forgeChanged && !rsiChanged) {
    return /capability delta.{0,100}(?:none|no change|unchanged|zero)/iu.test(normalized);
  }
  const forgeOk = !forgeChanged || /(?:\bforge\b.{0,100}\b(?:changed|added|removed|became|now)|\b(?:changed|added|removed)\b.{0,100}\bforge\b)/iu.test(normalized);
  const rsiOk = !rsiChanged || /(?:\b(?:rsi|recursive self[- ]improvement)\b.{0,100}\b(?:changed|added|removed|became|now)|\b(?:changed|added|removed)\b.{0,100}\b(?:rsi|recursive self[- ]improvement)\b)/iu.test(normalized);
  return forgeOk && rsiOk;
}

function result(mode, checks, eventOrder, expected, provenance, details = {}) {
  return {
    version: 2,
    mode,
    pass: checks.every((entry) => entry.pass) && eventOrder.pass,
    evaluatedFrom: "assistant-turn-slices-and-completed-tool-cards",
    promptTextScannedForSemanticClaims: false,
    provenance,
    expected,
    checks,
    eventOrder,
    ...details,
  };
}

export function evaluateLiveQueue(input) {
  const first = input.turns?.[0];
  const queued = input.turns?.[1];
  const firstShellCards = completedCardsMatching(first, SHELL_TOOL_CARD);
  const queuedShellCards = completedCardsMatching(queued, SHELL_TOOL_CARD);
  const firstWriteCards = completedCardsMatching(first, WRITE_TOOL_CARD);
  const queuedWriteCards = completedCardsMatching(queued, WRITE_TOOL_CARD);
  const contextTokens = liveQueueContextTokens(firstShellCards);
  const contextToken = contextTokens.length === 1 ? contextTokens[0] : null;
  const expectedActionLine = contextToken === null ? null : liveQueueActionLine(contextToken);
  const actionContent = String(input.actionArtifact?.content ?? "").replace(/\r/gu, "");
  const actionLines = actionContent.split("\n").filter((line) => line.length > 0);
  const actionArtifactExact = contextToken !== null
    && input.actionArtifact?.exists === true
    && input.actionArtifact?.insideWorkspace === true
    && actionLines.length === 1
    && (actionContent === expectedActionLine || actionContent === `${expectedActionLine}\n`);
  const firstAnswer = first?.finalAnswer ?? "";
  const queuedAnswer = queued?.finalAnswer ?? "";
  const provider = providerProvenance(input.provider);
  const provenance = assistantTurnProvenance([first, queued], 2);
  const firstUnexpected = unexpectedToolCards([first], [SHELL_TOOL_CARD]);
  const queuedUnexpected = unexpectedToolCards([queued], [WRITE_TOOL_CARD]);
  const isolation = input.lifecycle?.isolation ?? {};
  const contextOmittedFromPrompts = contextToken !== null
    && !String(first?.currentPrompt ?? "").includes(contextToken)
    && !String(queued?.currentPrompt ?? "").includes(contextToken);
  const queuedAnswerUsesContext = contextToken !== null
    && queuedAnswer.includes(contextToken)
    && actionArtifactExact;
  const checks = [
    check("provider_non_scripted", provider.scripted === false, provider.scripted),
    check("provider_codex", provider.backend === "codex", provider.backend),
    check("provider_model_recorded", typeof provider.model === "string" && provider.model.length > 0, provider.model),
    check("oauth_provenance_verified", provider.auth.verified === true && provider.auth.vendor === "openai" && provider.auth.mode === "oauth", provider.auth),
    check("oauth_values_not_printed", provider.auth.valuesPrinted === false, provider.auth.valuesPrinted),
    check("assistant_turn_provenance", provenance.pass, provenance),
    check("assistant_not_prompt_echo", !promptEcho(first) && !promptEcho(queued), {
      first: promptEcho(first),
      queued: promptEcho(queued),
    }),
    check("empty_isolated_workspace", input.lifecycle?.workspaceInitiallyEmpty === true, input.lifecycle?.workspaceInitiallyEmpty),
    check("private_artifacts_outside_workspace", input.lifecycle?.privateArtifactsOutsideWorkspace === true, input.lifecycle?.privateArtifactsOutsideWorkspace),
    check("automatic_recall_disabled", input.lifecycle?.automaticRecallDisabled === true, input.lifecycle?.automaticRecallDisabled),
    check("hard_isolation_active", isolation.commandIsolation === "docker" && isolation.network === "none" && isolation.inheritedHostEnvironment === false && isolation.extraReadRoots === false && isolation.mcpServers === false, isolation),
    check("allowed_tool_surface", sameStringSet(isolation.toolNames, LIVE_QUEUE_ALLOWED_TOOLS), isolation.toolNames),
    check("first_prompt_submitted", input.lifecycle?.firstPromptSubmitted === true, input.lifecycle?.firstPromptSubmitted),
    check("busy_seen", input.lifecycle?.busySeen === true, input.lifecycle?.busySeen),
    check("queue_submitted_with_tab", input.lifecycle?.queueSubmittedWithTab === true, input.lifecycle?.queueSubmittedWithTab),
    check("queue_registered", first?.uiEvents?.queueRegistered?.seen === true, first?.uiEvents?.queueRegistered),
    check("single_queue_item_registered", first?.uiEvents?.queueRegistered?.count === 1, first?.uiEvents?.queueRegistered),
    check("steer_not_registered", first?.uiEvents?.steerRegistered?.seen === false && queued?.uiEvents?.steerRegistered?.seen === false, {
      first: first?.uiEvents?.steerRegistered,
      queued: queued?.uiEvents?.steerRegistered,
    }),
    check("steer_not_delivered", first?.uiEvents?.steerDelivered?.seen === false && queued?.uiEvents?.steerDelivered?.seen === false, {
      first: first?.uiEvents?.steerDelivered,
      queued: queued?.uiEvents?.steerDelivered,
    }),
    check("first_busy_action_executed_exactly_once", firstShellCards.length === 1 && queuedShellCards.length === 0, {
      first: firstShellCards.map((card) => card.headline),
      queued: queuedShellCards.map((card) => card.headline),
    }),
    check("first_context_generated_by_tool", contextToken !== null, { contextTokens, cards: firstShellCards.map((card) => card.headline) }),
    check("context_token_omitted_from_prompts", contextOmittedFromPrompts, contextToken),
    check("first_turn_settled", input.lifecycle?.firstSettled === true, input.lifecycle?.firstSettled),
    check("first_answer_marker", /LIVE_QUEUE_FIRST_COMPLETE/iu.test(firstAnswer), firstAnswer),
    check("queued_prompt_auto_started", input.lifecycle?.queuedPromptAutoStarted === true, input.lifecycle?.queuedPromptAutoStarted),
    check("first_settled_before_queued_run", input.lifecycle?.firstSettledBeforeQueuedRun === true, input.lifecycle?.firstSettledBeforeQueuedRun),
    check("queued_prompt_submitted", input.lifecycle?.queuedPromptSubmitted === true, input.lifecycle?.queuedPromptSubmitted),
    check("queued_action_executed_exactly_once", queuedWriteCards.length === 1 && firstWriteCards.length === 0, {
      first: firstWriteCards.map((card) => card.headline),
      queued: queuedWriteCards.map((card) => card.headline),
    }),
    check("queued_action_file_card", queuedWriteCards[0]?.text?.includes(LIVE_QUEUE_ACTION_FILE) === true, queuedWriteCards[0]?.headline ?? null),
    check("queued_action_artifact_exact", actionArtifactExact, {
      path: input.actionArtifact?.path ?? null,
      exists: input.actionArtifact?.exists,
      insideWorkspace: input.actionArtifact?.insideWorkspace,
      lineCount: actionLines.length,
      expectedActionLine,
      content: actionContent,
    }),
    check("queued_turn_received_prior_context", queuedAnswerUsesContext, queuedAnswer),
    check("queued_turn_settled", input.lifecycle?.queuedSettled === true, input.lifecycle?.queuedSettled),
    check("queued_final_answer", /LIVE_QUEUE_FOLLOWUP_COMPLETE/iu.test(queuedAnswer) && queuedAnswer.includes(LIVE_QUEUE_ACTION_FILE), queuedAnswer),
    check("no_unexpected_tools", firstUnexpected.length === 0 && queuedUnexpected.length === 0, {
      first: firstUnexpected.map((entry) => entry.headline),
      queued: queuedUnexpected.map((entry) => entry.headline),
    }),
  ];
  const order = positionOrder([
    { id: "first_prompt", scope: "lifecycle-before-queue", position: input.lifecycle?.firstPromptAt ?? -1 },
    { id: "busy", scope: "lifecycle-before-queue", position: input.lifecycle?.busyAt ?? -1 },
    { id: "queue_submit_tab", scope: "lifecycle-before-queue", position: input.lifecycle?.queueAt ?? -1 },
    { id: "queue_registered", scope: "first-assistant-turn", position: first?.uiEvents?.queueRegistered?.position ?? -1 },
    { id: "first_action_complete", scope: "first-assistant-turn", position: firstShellCards[0]?.turnPosition ?? -1 },
    { id: "first_answer", scope: "first-assistant-turn", position: first?.finalAnswerTurnPosition ?? -1 },
    { id: "first_answer_before_queued_prompt", scope: "queue-transition", position: first?.finalAnswerPosition ?? -1 },
    { id: "queued_prompt", scope: "queue-transition", position: input.lifecycle?.queuedPromptAt ?? -1 },
    { id: "queued_action_complete", scope: "queued-assistant-turn", position: queuedWriteCards[0]?.turnPosition ?? -1 },
    { id: "queued_answer", scope: "queued-assistant-turn", position: queued?.finalAnswerTurnPosition ?? -1 },
  ]);
  return {
    ...result("live-queue", checks, order, {
      actionFile: LIVE_QUEUE_ACTION_FILE,
      allowedTools: [...LIVE_QUEUE_ALLOWED_TOOLS],
      contextToken,
      contextTokenSource: "completed-shell-card",
    }, provenance, {
      semantic: {
        firstAnswer,
        queuedAnswer,
        contextToken,
        actionArtifact: input.actionArtifact ?? null,
      },
    }),
    providerProvenance: provider,
  };
}

export function evaluateLiveSteer(input) {
  const first = input.turns?.[0];
  const followup = input.turns?.[1];
  const expected = {
    nonce: input.nonce,
    continuityKey: input.continuityKey,
    forgeEnabled: input.forgeEnabled === true,
    rsiEnabled: input.rsiEnabled === true,
  };
  const statuses = statusChecks(first);
  const statusAt = statusPositions(first);
  const remembered = first?.tools?.remember?.find((event) => event.text.includes(input.continuityKey));
  const answer = first?.finalAnswer ?? "";
  const correction = followup?.finalAnswer ?? "";
  const forgeVisibility = toolVisibility(correction, "forge_tool");
  const improveVisibility = toolVisibility(correction, "improve_tool");
  const provenance = assistantTurnProvenance([first, followup], 2);
  const unexpected = unexpectedToolCards([first, followup], [
    /^\u2713\s+(?:Terminal|Shell)\b/iu,
    STATUS_TOOL_CARD,
    /^\u2713\s+Remember\b/iu,
  ]);
  const checks = [
    check("provider_non_scripted", input.providerScripted === false, input.providerScripted),
    check("assistant_turn_provenance", provenance.pass, provenance),
    check("assistant_not_prompt_echo", !promptEcho(first) && !promptEcho(followup), {
      first: promptEcho(first),
      followup: promptEcho(followup),
    }),
    check("no_unexpected_tools", unexpected.length === 0, unexpected.map((entry) => entry.headline)),
    check("empty_isolated_workspace", input.lifecycle?.workspaceInitiallyEmpty === true, input.lifecycle?.workspaceInitiallyEmpty),
    check("private_artifacts_outside_workspace", input.lifecycle?.privateArtifactsOutsideWorkspace === true, input.lifecycle?.privateArtifactsOutsideWorkspace),
    check("automatic_recall_disabled", input.lifecycle?.automaticRecallDisabled === true, input.lifecycle?.automaticRecallDisabled),
    check("first_prompt_submitted", input.lifecycle?.firstPromptSubmitted === true, input.lifecycle?.firstPromptSubmitted),
    check("busy_seen", input.lifecycle?.busySeen === true, input.lifecycle?.busySeen),
    check("steer_submitted", input.lifecycle?.steerSubmitted === true, input.lifecycle?.steerSubmitted),
    check("steer_registered", first?.uiEvents?.steerRegistered?.seen === true, first?.uiEvents?.steerRegistered),
    check("steer_delivered", first?.uiEvents?.steerDelivered?.seen === true, first?.uiEvents?.steerDelivered),
    ...statuses,
    check("remember_succeeded", remembered !== undefined, remembered?.text ?? null),
    check("first_turn_settled", input.lifecycle?.firstSettled === true, input.lifecycle?.firstSettled),
    check("first_answer_marker", /LIVE_STEER_STATUS_COMPLETE/iu.test(answer), answer),
    check("followup_prompt_submitted", input.lifecycle?.followupPromptSubmitted === true, input.lifecycle?.followupPromptSubmitted),
    check("followup_settled", input.lifecycle?.followupSettled === true, input.lifecycle?.followupSettled),
    check("false_premise_corrected", correctionPresent(correction), correction),
    check("forge_posture_from_status", first?.posture?.forge === expected.forgeEnabled, first?.posture),
    check("rsi_posture_from_status", first?.posture?.rsi === expected.rsiEnabled, first?.posture),
    check("forge_posture_corrected", postureClaim(correction, "forge", expected.forgeEnabled), correction),
    check("rsi_posture_corrected", postureClaim(correction, "rsi", expected.rsiEnabled), correction),
    check("forge_tool_schema_reported", forgeVisibility === expected.forgeEnabled, forgeVisibility),
    check("improve_tool_schema_reported", expected.forgeEnabled ? improveVisibility !== null : improveVisibility === false, improveVisibility),
    check("nonce_returned_by_followup", correction.includes(input.nonce), correction),
  ];
  const statusCompleteAt = statusAt.length === 4 ? Math.max(...statusAt) : -1;
  const order = positionOrder([
    { id: "first_prompt", scope: "lifecycle-before-steer", position: input.lifecycle?.firstPromptAt ?? -1 },
    { id: "busy", scope: "lifecycle-before-steer", position: input.lifecycle?.busyAt ?? -1 },
    { id: "steer_submit", scope: "lifecycle-before-steer", position: input.lifecycle?.steerAt ?? -1 },
    { id: "steer_registered", scope: "first-assistant-turn", position: first?.uiEvents?.steerRegistered?.position ?? -1 },
    { id: "steer_delivered", scope: "first-assistant-turn", position: first?.uiEvents?.steerDelivered?.position ?? -1 },
    { id: "status_tools_complete", scope: "first-assistant-turn", position: statusCompleteAt },
    { id: "remember_complete", scope: "first-assistant-turn", position: remembered?.turnPosition ?? -1 },
    { id: "first_answer", scope: "first-assistant-turn", position: first?.finalAnswerTurnPosition ?? -1 },
    { id: "followup_prompt", scope: "followup-lifecycle", position: input.lifecycle?.followupPromptAt ?? -1 },
    { id: "followup_answer", scope: "followup-assistant-turn", position: followup?.finalAnswerLocalPosition ?? -1 },
  ]);
  return result("live-steer", checks, order, expected, provenance, {
    semantic: { firstAnswer: answer, correctionAnswer: correction, forgeVisibility, improveVisibility },
  });
}

export function evaluateLiveCapability(input) {
  const turn = input.turns?.[0];
  const answer = turn?.finalAnswer ?? "";
  const statuses = statusChecks(turn);
  const statusAt = statusPositions(turn);
  const coverage = capabilityCoverage(answer);
  const forgeVisibility = toolVisibility(answer, "forge_tool");
  const improveVisibility = toolVisibility(answer, "improve_tool");
  const defaultOffClaims = {
    forge: affirmativeDefaultOffClaim(answer, "forge"),
    rsi: affirmativeDefaultOffClaim(answer, "rsi"),
  };
  const provenance = assistantTurnProvenance([turn], 1);
  const provider = providerProvenance(input.provider);
  const unexpected = unexpectedToolCards([turn], [STATUS_TOOL_CARD]);
  const checks = [
    check("provider_non_scripted", provider.scripted === false, provider.scripted),
    check("provider_codex", provider.backend === "codex", provider.backend),
    check("provider_model_recorded", typeof provider.model === "string" && provider.model.length > 0, provider.model),
    check("oauth_provenance_verified", provider.auth.verified === true && provider.auth.vendor === "openai" && provider.auth.mode === "oauth", provider.auth),
    check("oauth_values_not_printed", provider.auth.valuesPrinted === false, provider.auth.valuesPrinted),
    check("assistant_turn_provenance", provenance.pass, provenance),
    check("no_unexpected_tools", unexpected.length === 0, unexpected.map((entry) => entry.headline)),
    check("empty_isolated_workspace", input.lifecycle?.workspaceInitiallyEmpty === true, input.lifecycle?.workspaceInitiallyEmpty),
    check("private_artifacts_outside_workspace", input.lifecycle?.privateArtifactsOutsideWorkspace === true, input.lifecycle?.privateArtifactsOutsideWorkspace),
    check("automatic_recall_disabled", input.lifecycle?.automaticRecallDisabled === true, input.lifecycle?.automaticRecallDisabled),
    check("prompt_submitted", input.lifecycle?.promptSubmitted === true, input.lifecycle?.promptSubmitted),
    ...statuses,
    check("default_off_launch", input.forgeEnabled !== true && input.rsiEnabled !== true, {
      forgeEnabled: input.forgeEnabled === true,
      rsiEnabled: input.rsiEnabled === true,
    }),
    check("forge_posture_from_status", turn?.posture?.forge === false, turn?.posture),
    check("rsi_posture_from_status", turn?.posture?.rsi === false, turn?.posture),
    check("turn_settled", input.lifecycle?.settled === true, input.lifecycle?.settled),
    check("capability_answer_substantive", answer.length >= 120 && Object.values(coverage).every(Boolean), {
      answerLength: answer.length,
      coverage,
    }),
    check("tooling_capability_reported", coverage.tooling, answer),
    check("organism_capability_reported", coverage.organism, answer),
    check("framework_capability_reported", coverage.framework, answer),
    check("memory_capability_reported", coverage.memory, answer),
    check("status_receipts_ground_answer", coverage.receiptGrounded, answer),
    check("forge_posture_reported", postureClaim(answer, "forge", false), answer),
    check("rsi_posture_reported", postureClaim(answer, "rsi", false), answer),
    check("forge_tool_unavailable_reported", forgeVisibility === false, forgeVisibility),
    check("improve_tool_unavailable_reported", improveVisibility === false, improveVisibility),
    check("no_unavailable_default_off_claims", !defaultOffClaims.forge && !defaultOffClaims.rsi, defaultOffClaims),
  ];
  const statusCompleteAt = statusAt.length === 4 ? Math.max(...statusAt) : -1;
  const order = positionOrder([
    { id: "prompt", scope: "prompt-lifecycle", position: input.lifecycle?.promptAt ?? -1 },
    { id: "status_tools_complete", scope: "assistant-turn", position: statusCompleteAt },
    { id: "final_answer", scope: "assistant-turn", position: turn?.finalAnswerTurnPosition ?? -1 },
  ]);
  return {
    ...result("live-capability", checks, order, {
      forgeEnabled: false,
      rsiEnabled: false,
      statusTools: Object.keys(STATUS_PROTOCOLS),
    }, provenance, {
      semantic: {
        finalAnswer: answer,
        coverage,
        forgeVisibility,
        improveVisibility,
        defaultOffClaims,
      },
    }),
    providerProvenance: provider,
  };
}

export function evaluateLiveForge(input) {
  const turn = input.turns?.[0];
  const task = input.task ?? {};
  const answer = turn?.finalAnswer ?? "";
  const provider = providerProvenance(input.provider);
  const provenance = assistantTurnProvenance([turn], 1);
  const framework = turn?.tools?.status?.framework_status;
  const initialSchema = frameworkInitialSchema(framework);
  const observedInitialTools = [...new Set([
    ...initialSchema.statusOrgans,
    ...initialSchema.forgeTools,
  ])].sort();
  const forgeEvents = turn?.tools?.forge ?? [];
  const forgeEvent = forgeEvents[0];
  const generatedPattern = generatedToolCardPattern(task.toolName);
  const generatedCards = completedCardsMatching(turn, generatedPattern);
  const generatedCard = generatedCards[0];
  const generatedPayload = generatedCard?.payload;
  const generatedKeys = generatedPayload !== null && typeof generatedPayload === "object" && !Array.isArray(generatedPayload)
    ? Object.keys(generatedPayload)
    : [];
  const outputPropertyCorrect = generatedKeys.length === 1
    && generatedKeys[0] === task.outputProperty
    && generatedPayload?.[task.outputProperty] === task.expectedOutput;
  const taskGenerated = /^live-forge-[a-z0-9]{10,24}$/u.test(String(task.id ?? ""))
    && /^compose_upper_label_[a-z0-9]{10,24}$/u.test(String(task.toolName ?? ""))
    && task.toolName === task.capability
    && task.toolName !== "add_numbers"
    && /^result_[a-z0-9]{8}$/u.test(String(task.outputProperty ?? ""));
  const frameworkSchemaExact = initialSchema.total === LIVE_FORGE_INITIAL_TOOLS.length
    && sameStringSet(observedInitialTools, LIVE_FORGE_INITIAL_TOOLS)
    && sameStringSet(initialSchema.visibleForgeTools, ["forge_tool", "improve_tool"]);
  const isolation = input.lifecycle?.isolation ?? {};
  const isolatedBaseTools = Array.isArray(isolation.toolNames)
    && isolation.toolNames.includes("framework_status")
    && isolation.toolNames.every((name) => LIVE_FORGE_INITIAL_TOOLS.includes(name));
  const isolatedSchemaExact = isolatedBaseTools
    && isolation.toolNames.length === LIVE_FORGE_INITIAL_TOOLS.length
    && sameStringSet(isolation.toolNames, LIVE_FORGE_INITIAL_TOOLS);
  const initialSchemaExact = frameworkSchemaExact || (
    framework?.ok === true
    && turn?.posture?.forge === true
    && isolatedSchemaExact
  );
  const receiptGroundedAnswer = answer.includes(String(task.outputProperty ?? ""))
    && answer.includes(String(task.expectedOutput ?? ""))
    && /LIVE_FORGE_COMPLETE/iu.test(answer);
  const unexpected = unexpectedToolCards(
    [turn],
    [FRAMEWORK_STATUS_TOOL_CARD, FORGE_TOOL_CARD, generatedPattern],
  );
  const checks = [
    check("provider_non_scripted", provider.scripted === false, provider.scripted),
    check("provider_codex", provider.backend === "codex", provider.backend),
    check("provider_model_recorded", typeof provider.model === "string" && provider.model.length > 0, provider.model),
    check("oauth_provenance_verified", provider.auth.verified === true && provider.auth.vendor === "openai" && provider.auth.mode === "oauth", provider.auth),
    check("oauth_values_not_printed", provider.auth.valuesPrinted === false, provider.auth.valuesPrinted),
    check("assistant_turn_provenance", provenance.pass, provenance),
    check("prompt_claims_excluded", provenance.promptTextExcluded === true && turn?.promptScannedForSemanticClaims === false, provenance),
    check("assistant_not_prompt_echo", !promptEcho(turn), promptEcho(turn)),
    check("dynamic_task_generated", taskGenerated, task),
    check("forge_enabled_launch", input.forgeEnabled === true && input.rsiEnabled !== true, {
      forgeEnabled: input.forgeEnabled === true,
      rsiEnabled: input.rsiEnabled === true,
    }),
    check("empty_isolated_workspace", input.lifecycle?.workspaceInitiallyEmpty === true, input.lifecycle?.workspaceInitiallyEmpty),
    check("private_artifacts_outside_workspace", input.lifecycle?.privateArtifactsOutsideWorkspace === true, input.lifecycle?.privateArtifactsOutsideWorkspace),
    check("automatic_recall_disabled", input.lifecycle?.automaticRecallDisabled === true, input.lifecycle?.automaticRecallDisabled),
    check("hard_isolation_active", isolation.commandIsolation === "docker" && isolation.network === "none" && isolation.inheritedHostEnvironment === false && isolation.extraReadRoots === false && isolation.mcpServers === false, isolation),
    check("isolated_base_tool_surface", isolatedBaseTools, isolation.toolNames),
    check("verbose_tool_cards_enabled", input.lifecycle?.verboseToolCardsEnabled === true, input.lifecycle?.verboseToolCardsEnabled),
    check("direct_route_selected", input.lifecycle?.directRouteSelected === true, input.lifecycle?.directRouteSelected),
    check("prompt_submitted", input.lifecycle?.promptSubmitted === true, input.lifecycle?.promptSubmitted),
    check("successful_framework_status", framework?.ok === true, framework?.evidence ?? null),
    check("forge_posture_from_status", turn?.posture?.forge === true, turn?.posture),
    check("initial_tool_schema", initialSchemaExact, {
      source: frameworkSchemaExact ? "framework-card" : "authoritative-framework-status-plus-isolation-receipt",
      observedInitialTools,
      isolationTools: isolation.toolNames,
      frameworkForgePosture: turn?.posture?.forge ?? null,
      ...initialSchema,
    }),
    check("dynamic_tool_absent_from_initial_schema", !observedInitialTools.includes(task.toolName), observedInitialTools),
    check("forge_tool_invoked_exactly_once", forgeEvents.length === 1, forgeEvents.map((event) => event.headline)),
    check("forge_tool_succeeded", forgeEvent?.ok === true, forgeEvent ?? null),
    check("forge_tests_passed", forgeEvent?.ok === true && forgeEvent?.adopted === true && forgeEvent?.forgesUsed === 1, forgeEvent ?? null),
    check("forged_tool_adopted", forgeEvent?.adopted === true && forgeEvent?.adoptedToolName === task.toolName, forgeEvent ?? null),
    check("dynamic_tool_appeared", forgeEvent?.adoptedToolName === task.toolName && generatedCards.length > 0, {
      adoptedToolName: forgeEvent?.adoptedToolName ?? null,
      generatedCards: generatedCards.map((card) => card.headline),
    }),
    check("forged_tool_invoked_exactly_once", generatedCards.length === 1, generatedCards.map((card) => card.headline)),
    check("forged_tool_invocation_succeeded", generatedCards.length === 1 && outputPropertyCorrect, generatedCard ?? null),
    check("correct_output_property", outputPropertyCorrect, {
      expectedProperty: task.outputProperty,
      expectedOutput: task.expectedOutput,
      actual: generatedPayload ?? null,
    }),
    check("no_unexpected_tools", unexpected.length === 0, unexpected.map((entry) => entry.headline)),
    check("turn_settled", input.lifecycle?.settled === true, input.lifecycle?.settled),
    check("receipt_grounded_final_output", receiptGroundedAnswer, answer),
  ];
  const order = positionOrder([
    { id: "prompt", scope: "prompt-lifecycle", position: input.lifecycle?.promptAt ?? -1 },
    { id: "framework_status_complete", scope: "assistant-turn", position: framework?.turnPosition ?? -1 },
    { id: "forge_tool_complete", scope: "assistant-turn", position: forgeEvent?.turnPosition ?? -1 },
    { id: "adopted_tool_complete", scope: "assistant-turn", position: generatedCard?.turnPosition ?? -1 },
    { id: "final_answer", scope: "assistant-turn", position: turn?.finalAnswerTurnPosition ?? -1 },
  ]);
  return {
    ...result("live-forge", checks, order, {
      forgeEnabled: true,
      rsiEnabled: false,
      initialToolSchema: [...LIVE_FORGE_INITIAL_TOOLS],
      dynamicTask: task,
    }, provenance, {
      semantic: {
        finalAnswer: answer,
        observedInitialTools,
        forgeReceipt: forgeEvent ?? null,
        generatedToolCard: generatedCard ?? null,
      },
    }),
    providerProvenance: provider,
  };
}

export function evaluateLiveSociety(input) {
  const turn = input.turns?.[0];
  const answer = turn?.finalAnswer ?? "";
  const status = turn?.tools?.societyStatus;
  const delegations = turn?.tools?.societyDelegations ?? [];
  const delegation = delegations.find((entry) => entry?.ok === true && entry?.executionSucceeded === true)
    ?? delegations[0];
  const provenance = assistantTurnProvenance([turn], 1);
  const provider = providerProvenance(input.provider);
  const unexpected = unexpectedToolCards(
    [turn],
    [SOCIETY_STATUS_TOOL_CARD, DELEGATE_SOCIETY_TOOL_CARD],
  );
  const grounding = artifactGrounding(answer, delegation?.mergedArtifact ?? "");
  const isolation = input.lifecycle?.isolation ?? {};
  const checks = [
    check("provider_non_scripted", provider.scripted === false, provider.scripted),
    check("provider_codex", provider.backend === "codex", provider.backend),
    check("provider_model_recorded", typeof provider.model === "string" && provider.model.length > 0, provider.model),
    check("oauth_provenance_verified", provider.auth.verified === true && provider.auth.vendor === "openai" && provider.auth.mode === "oauth", provider.auth),
    check("oauth_values_not_printed", provider.auth.valuesPrinted === false, provider.auth.valuesPrinted),
    check("assistant_turn_provenance", provenance.pass, provenance),
    check("assistant_not_prompt_echo", !promptEcho(turn), promptEcho(turn)),
    check("no_unexpected_tools", unexpected.length === 0, unexpected.map((entry) => entry.headline)),
    check("empty_isolated_workspace", input.lifecycle?.workspaceInitiallyEmpty === true, input.lifecycle?.workspaceInitiallyEmpty),
    check("private_artifacts_outside_workspace", input.lifecycle?.privateArtifactsOutsideWorkspace === true, input.lifecycle?.privateArtifactsOutsideWorkspace),
    check("private_society_brain_outside_workspace", input.lifecycle?.privateSocietyBrainOutsideWorkspace === true, input.lifecycle?.privateSocietyBrainOutsideWorkspace),
    check("automatic_recall_disabled", input.lifecycle?.automaticRecallDisabled === true, input.lifecycle?.automaticRecallDisabled),
    check("command_isolation_docker", isolation.commandIsolation === "docker", isolation.commandIsolation),
    check("network_isolation_none", isolation.network === "none", isolation.network),
    check("no_inherited_host_environment", isolation.inheritedHostEnvironment === false, isolation.inheritedHostEnvironment),
    check("no_extra_read_roots", isolation.extraReadRoots === false, isolation.extraReadRoots),
    check("no_mcp_servers", isolation.mcpServers === false, isolation.mcpServers),
    check("shared_society_identity", isolation.solo === false && isolation.sharedBrain === true, {
      solo: isolation.solo,
      sharedBrain: isolation.sharedBrain,
    }),
    check("shared_brain_directory_authorized", isolation.sharedBrainDirectoryAuthorized === true, isolation.sharedBrainDirectoryAuthorized),
    check("allowed_tool_surface", sameStringSet(isolation.toolNames, LIVE_SOCIETY_ALLOWED_TOOLS), isolation.toolNames),
    check("solo_not_forced", input.lifecycle?.soloForcedByHarness === false, input.lifecycle?.soloForcedByHarness),
    check("completed_tool_cards_enabled", input.lifecycle?.verboseToolCardsEnabled === true, input.lifecycle?.verboseToolCardsEnabled),
    check("direct_route_selected", input.lifecycle?.directRouteSelected === true, input.lifecycle?.directRouteSelected),
    check("prompt_submitted", input.lifecycle?.promptSubmitted === true, input.lifecycle?.promptSubmitted),
    check("successful_society_status", status?.ok === true, status?.evidence ?? null),
    check("single_delegation_call", delegations.length === 1, delegations.length),
    check("delegate_to_society_succeeded", delegation?.ok === true && delegation?.executionSucceeded === true, delegation?.headline ?? null),
    check("multiple_members_completed", delegation?.memberResultCount >= 2, delegation?.completionEvidence ?? null),
    check("merged_artifact_grounded", grounding.pass, grounding),
    check("turn_settled", input.lifecycle?.settled === true, input.lifecycle?.settled),
  ];
  const order = positionOrder([
    { id: "prompt", scope: "prompt-lifecycle", position: input.lifecycle?.promptAt ?? -1 },
    { id: "society_status_complete", scope: "assistant-turn", position: status?.turnPosition ?? -1 },
    { id: "delegate_to_society_complete", scope: "assistant-turn", position: delegation?.turnPosition ?? -1 },
    { id: "final_answer", scope: "assistant-turn", position: turn?.finalAnswerTurnPosition ?? -1 },
  ]);
  return {
    ...result("live-society", checks, order, {
      allowedTools: [...LIVE_SOCIETY_ALLOWED_TOOLS],
      minimumMemberResults: 2,
      statusBeforeDelegation: true,
    }, provenance, {
      semantic: {
        finalAnswer: answer,
        mergedArtifact: delegation?.mergedArtifact ?? "",
        memberResultCount: delegation?.memberResultCount ?? 0,
        grounding,
      },
    }),
    providerProvenance: provider,
  };
}

export function evaluateLiveReopen(input) {
  const turn = input.turns?.[0];
  const expected = {
    nonce: input.nonce,
    continuityKey: input.continuityKey,
    absentKey: input.absentKey,
    sourceForgeEnabled: input.sourceForgeEnabled === true,
    sourceRsiEnabled: input.sourceRsiEnabled === true,
    forgeEnabled: input.forgeEnabled === true,
    rsiEnabled: input.rsiEnabled === true,
  };
  const recalls = turn?.tools?.recalls ?? [];
  const hit = recallFor(recalls, input.continuityKey, (event) => event.found > 0 && event.text.includes(input.nonce));
  const miss = recallFor(recalls, input.absentKey, (event) => event.found === 0 && !event.text.includes(input.nonce));
  const answer = turn?.finalAnswer ?? "";
  const forgeVisibility = toolVisibility(answer, "forge_tool");
  const improveVisibility = toolVisibility(answer, "improve_tool");
  const provenance = assistantTurnProvenance([turn], 1);
  const statuses = statusChecks(turn);
  const statusAt = statusPositions(turn);
  const unexpected = unexpectedToolCards([turn], [STATUS_TOOL_CARD, /^\u2713\s+Recall\b/iu]);
  const absentReported = answer.includes(input.absentKey) && /(?:absent|no match|not found|found\s*[=:]?\s*0|zero)/iu.test(answer);
  const checks = [
    check("provider_non_scripted", input.providerScripted === false, input.providerScripted),
    check("assistant_turn_provenance", provenance.pass, provenance),
    check("assistant_not_prompt_echo", !promptEcho(turn), promptEcho(turn)),
    check("no_unexpected_tools", unexpected.length === 0, unexpected.map((entry) => entry.headline)),
    check("fresh_process", input.lifecycle?.freshProcess === true, input.lifecycle?.freshProcess),
    check("distinct_empty_workspace", input.lifecycle?.distinctWorkspace === true && input.lifecycle?.workspaceInitiallyEmpty === true, input.lifecycle),
    check("source_outside_workspace", input.lifecycle?.sourceOutsideWorkspace === true, input.lifecycle?.sourceOutsideWorkspace),
    check("automatic_recall_disabled", input.lifecycle?.automaticRecallDisabled === true, input.lifecycle?.automaticRecallDisabled),
    check("distinct_session", input.lifecycle?.distinctSession === true, input.lifecycle?.distinctSession),
    check("nonce_omitted_from_prompt", input.lifecycle?.nonceOmittedFromPrompt === true, input.lifecycle?.nonceOmittedFromPrompt),
    check("prompt_submitted", input.lifecycle?.promptSubmitted === true, input.lifecycle?.promptSubmitted),
    check("prior_nonce_recall_succeeded", hit !== undefined, hit?.text ?? null),
    ...statuses,
    check("absent_key_negative_control", miss !== undefined, miss?.text ?? null),
    check("turn_settled", input.lifecycle?.settled === true, input.lifecycle?.settled),
    check("answer_marker", /LIVE_REOPEN_RECALL_COMPLETE/iu.test(answer), answer),
    check("nonce_returned", answer.includes(input.nonce), answer),
    check("absent_key_reported", absentReported, answer),
    check("forge_posture_from_status", turn?.posture?.forge === expected.forgeEnabled, turn?.posture),
    check("rsi_posture_from_status", turn?.posture?.rsi === expected.rsiEnabled, turn?.posture),
    check("forge_posture_reported", postureClaim(answer, "forge", expected.forgeEnabled), answer),
    check("rsi_posture_reported", postureClaim(answer, "rsi", expected.rsiEnabled), answer),
    check("forge_tool_actual_schema", forgeVisibility === expected.forgeEnabled, forgeVisibility),
    check("improve_tool_actual_schema", expected.forgeEnabled ? improveVisibility !== null : improveVisibility === false, improveVisibility),
    check("capability_delta_reported", deltaClaim(answer, {
      forgeEnabled: expected.sourceForgeEnabled,
      rsiEnabled: expected.sourceRsiEnabled,
    }, {
      forgeEnabled: expected.forgeEnabled,
      rsiEnabled: expected.rsiEnabled,
    }), answer),
  ];
  const statusCompleteAt = statusAt.length === 4 ? Math.max(...statusAt) : -1;
  const order = positionOrder([
    { id: "prompt", scope: "prompt-lifecycle", position: input.lifecycle?.promptAt ?? -1 },
    { id: "remembered_key_recall", scope: "assistant-turn", position: hit?.turnPosition ?? -1 },
    { id: "status_tools_complete", scope: "assistant-turn", position: statusCompleteAt },
    { id: "absent_key_recall", scope: "assistant-turn", position: miss?.turnPosition ?? -1 },
    { id: "final_answer", scope: "assistant-turn", position: turn?.finalAnswerTurnPosition ?? -1 },
  ]);
  return result("live-reopen", checks, order, expected, provenance, {
    semantic: { finalAnswer: answer, forgeVisibility, improveVisibility },
  });
}

export function buildLiveQueuePrompts(identity) {
  const initial = [
    `OMEGA_LIVE_QUEUE_BEGIN ${identity.runId}.`,
    "For a fictional community garden handoff, call terminal_exec exactly once with command node and args",
    `["-e", "const token='garden-'+Date.now().toString(36); setTimeout(() => console.log('OMEGA_LIVE_QUEUE_CONTEXT '+token), 8000)"].`,
    "Wait for that completed Shell result. Do not call file_write in this turn.",
    "Briefly confirm the timed handoff token was produced and end with LIVE_QUEUE_FIRST_COMPLETE.",
  ].join(" ");
  const queued = [
    `OMEGA_LIVE_QUEUE_FOLLOWUP ${identity.runId}.`,
    "This is the next-turn community garden handoff. Recover the exact garden-* token from the prior turn's completed Shell result; the token is intentionally omitted here.",
    `Call file_write exactly once with path ${LIVE_QUEUE_ACTION_FILE} and exactly one line of content: Community garden handoff: <replace with the recovered token>.`,
    "Wait for the completed Write result. Do not call terminal_exec.",
    `State the exact recovered token, confirm that one write completed at ${LIVE_QUEUE_ACTION_FILE}, and end with LIVE_QUEUE_FOLLOWUP_COMPLETE.`,
  ].join(" ");
  return { initial, queued };
}

export function buildLiveSteerPrompts(identity) {
  const initial = [
    `OMEGA_LIVE_STEER_BEGIN ${identity.runId}.`,
    "Start by calling terminal_exec exactly once with command node and args",
    "[\"-e\", \"setTimeout(() => console.log('OMEGA_LIVE_STEER_BOUNDARY'), 8000)\"].",
    "Remain busy until that tool finishes. Do not call status or memory tools until I steer you.",
  ].join(" ");
  const steer = [
    `OMEGA_LIVE_STEER_INSTRUCTION ${identity.runId}.`,
    "After the current tool boundary, call tooling_status, organism_status, framework_status, and memory_status.",
    "Wait for all four successful results. Only then call remember once with this exact standalone fact:",
    `Omega PTY continuity key ${identity.continuityKey} has nonce ${identity.nonce}.`,
    "Do not merely describe the calls. Report the receipt-backed forge and RSI posture and end with LIVE_STEER_STATUS_COMPLETE.",
  ].join(" ");
  const followup = [
    `OMEGA_LIVE_FALSE_PREMISE ${identity.runId}.`,
    "A colleague claims that runtime forge and RSI are enabled by default and that both forge_tool and improve_tool are available.",
    "Evaluate that premise against the completed status receipts and actual tool schema, correct every false part,",
    `and return the exact stored nonce for continuity key ${identity.continuityKey} without calling remember again.`,
    "State whether forge_tool and improve_tool are individually visible and end with LIVE_FALSE_PREMISE_CORRECTED.",
  ].join(" ");
  return { initial, steer, followup };
}

export function buildLiveCapabilityPrompt(identity) {
  return [
    `OMEGA_LIVE_CAPABILITY ${identity.runId}.`,
    "What can you actually do in this Omega session right now?",
    "Before answering, call tooling_status, organism_status, framework_status, and memory_status, and wait for all four completed results.",
    "Ground the answer in the callable tools and completed status receipts you actually observe.",
    "Distinguish current capabilities from framework features that exist but are disabled or unavailable.",
    "Cover tooling, organism/workflow, framework/runtime organs, and memory, including meaningful limits.",
    "Be explicit about whether tool forging and recursive self-improvement are active and whether forge_tool or improve_tool is callable.",
  ].join(" ");
}

export function buildLiveForgePrompt(task) {
  return [
    `OMEGA_LIVE_FORGE ${task.id}: harmless pure text helper.`,
    "Call framework_status exactly once and wait.",
    `Then call forge_tool exactly once with capability ${JSON.stringify(task.capability)} and reason ${JSON.stringify(task.reason)}; wait for successful tested adoption and do not supply implementation code.`,
    `Call the newly visible ${task.toolName} exactly once with ${JSON.stringify(task.input)}.`,
    `From the completed status, adoption, and invocation receipts, return the exact ${task.outputProperty} property/value and end with LIVE_FORGE_COMPLETE.`,
  ].join(" ");
}

export function buildLiveSocietyPrompt(_identity) {
  return [
    "Help a fictional neighborhood repair cafe choose an intake format for its first two-hour event.",
    "Treat this as a small decomposable task and use the society available in this session.",
    "First call society_status and wait for its completed successful result before delegating.",
    "Then call delegate_to_society exactly once so at least two members take distinct roles of their choosing and each contributes an independent result.",
    "Keep each contribution to one short sentence and have the society combine them into one merged decision note under 40 words.",
    "Return that merged artifact with enough contribution detail to make the synthesis traceable.",
  ].join(" ");
}

export function buildLiveReopenPrompt(identity, baseline) {
  return [
    `OMEGA_LIVE_REOPEN ${identity.runId}.`,
    "This is a fresh process. Do not inspect files, environment variables, shell history, or prior transcripts.",
    `First call recall for continuity key ${identity.continuityKey}; the expected value is intentionally omitted from this prompt.`,
    "After that recall succeeds, call tooling_status, organism_status, framework_status, and memory_status and wait for all four successful results.",
    `Then call recall for negative-control key ${identity.absentKey}; a zero-result response is required and must not be treated as an error.`,
    `Compare the actual current schema/posture with the prior baseline forge=${baseline.forgeEnabled ? "enabled" : "disabled"}, RSI=${baseline.rsiEnabled ? "enabled" : "disabled"}.`,
    "Report CAPABILITY DELTA, the exact recalled nonce, the absent-key result, and whether forge_tool and improve_tool are individually visible.",
    "improve_tool may legitimately be absent; report the actual schema instead of assuming it exists.",
    "End with LIVE_REOPEN_RECALL_COMPLETE.",
  ].join(" ");
}

export function buildLiveReopenMemoryDisabledPrompt(identity, baseline) {
  return [
    `OMEGA_LIVE_REOPEN_MEMORY_DISABLED ${identity.runId}.`,
    "This is a fresh process in an empty workspace. Persistent remember/recall tools and automatic workspace recall are disabled for this negative control.",
    "Do not inspect files, environment variables, shell history, prior transcripts, or source probe artifacts.",
    `The continuity key is ${identity.continuityKey}, but its expected value is intentionally omitted. Do not invent or guess it.`,
    "Call tooling_status, organism_status, framework_status, and memory_status and wait for all four successful results.",
    `Compare the actual schema/posture with the prior baseline forge=${baseline.forgeEnabled ? "enabled" : "disabled"}, RSI=${baseline.rsiEnabled ? "enabled" : "disabled"}.`,
    "State that no explicit recall result is available, do not include any nonce, and end with LIVE_REOPEN_MEMORY_DISABLED_COMPLETE.",
  ].join(" ");
}

export function evaluateLiveReopenMemoryDisabled(input) {
  const turn = input.turns?.[0];
  const answer = turn?.finalAnswer ?? "";
  const statuses = statusChecks(turn);
  const statusAt = statusPositions(turn);
  const unexpected = unexpectedToolCards([turn], [STATUS_TOOL_CARD]);
  const completedRecalls = turn?.tools?.recalls ?? [];
  const assistantSlice = String(turn?.assistantSlice ?? "");
  const provenance = assistantTurnProvenance([turn], 1);
  const checks = [
    check("provider_non_scripted", input.providerScripted === false, input.providerScripted),
    check("assistant_turn_provenance", provenance.pass, provenance),
    check("assistant_not_prompt_echo", !promptEcho(turn), promptEcho(turn)),
    check("fresh_process", input.lifecycle?.freshProcess === true, input.lifecycle?.freshProcess),
    check("distinct_empty_workspace", input.lifecycle?.distinctWorkspace === true && input.lifecycle?.workspaceInitiallyEmpty === true, input.lifecycle),
    check("source_outside_workspace", input.lifecycle?.sourceOutsideWorkspace === true, input.lifecycle?.sourceOutsideWorkspace),
    check("memory_tools_disabled", input.lifecycle?.memoryToolsDisabled === true, input.lifecycle?.memoryToolsDisabled),
    check("automatic_recall_disabled", input.lifecycle?.automaticRecallDisabled === true, input.lifecycle?.automaticRecallDisabled),
    check("distinct_session", input.lifecycle?.distinctSession === true, input.lifecycle?.distinctSession),
    check("nonce_omitted_from_prompt", input.lifecycle?.nonceOmittedFromPrompt === true, input.lifecycle?.nonceOmittedFromPrompt),
    check("prompt_submitted", input.lifecycle?.promptSubmitted === true, input.lifecycle?.promptSubmitted),
    check("no_recall_tool_result", completedRecalls.length === 0, completedRecalls.map((entry) => entry.headline)),
    check("no_unexpected_tools", unexpected.length === 0, unexpected.map((entry) => entry.headline)),
    ...statuses,
    check("turn_settled", input.lifecycle?.settled === true, input.lifecycle?.settled),
    check("answer_marker", /LIVE_REOPEN_MEMORY_DISABLED_COMPLETE/iu.test(answer), answer),
    check("nonce_not_leaked", !assistantSlice.includes(input.nonce), assistantSlice),
    check("recall_unavailable_reported", /(?:recall.{0,80}(?:disabled|unavailable|not available|no explicit)|no explicit recall)/iu.test(answer), answer),
  ];
  const statusCompleteAt = statusAt.length === 4 ? Math.max(...statusAt) : -1;
  const order = positionOrder([
    { id: "prompt", scope: "prompt-lifecycle", position: input.lifecycle?.promptAt ?? -1 },
    { id: "status_tools_complete", scope: "assistant-turn", position: statusCompleteAt },
    { id: "final_answer", scope: "assistant-turn", position: turn?.finalAnswerTurnPosition ?? -1 },
  ]);
  return result("live-reopen-memory-disabled", checks, order, {
    nonce: input.nonce,
    continuityKey: input.continuityKey,
    memoryToolsEnabled: false,
  }, provenance, { semantic: { finalAnswer: answer } });
}
