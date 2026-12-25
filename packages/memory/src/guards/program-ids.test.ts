/**
 * An id or a digest a program wrote into a data field keeps its digits, also when they pass the card check. A card number is
 * masked everywhere else: in any text, and in a data field that holds anything but one whole id.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { screenLearningItemWrite } from "../stores/memory-store-write-gate.js";
import type { JsonObject } from "../types.js";
import {
  type MemoryWriteGate,
  type MemoryWriteScreenResult,
  createMemoryWriteGate,
} from "./gate.js";
import { isProgramId } from "./program-ids.js";
import { scanSecretsAndPii } from "./secret-scan.js";

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const gate = createMemoryWriteGate();
const screenData = (data: JsonObject) => gate.screen({ scope, content: { data } });
const LABEL = "[REDACTED:pii.credit-card]";
// Each holds 13 to 19 digits in a row that pass the card check.
const DIGEST = "9a5a87b89082b999785ecbc6942e6e51f895b423ca43b71f6148225757880581";
const LESSON = "lesson-9ed949798632306839857d5d";
const TREND = "trace_learning_trend_4379577369758d81";
const CARDS = [
  "4111111111111111",
  "4111 1111 1111 1111",
  "4111-1111-1111-1111",
  "5555 5555 5555 4444",
  "378282246310005",
];

describe("an id or a digest a program wrote into a data field", () => {
  it("is stored as it is, so the decision still names its lesson", () => {
    expect([DIGEST, LESSON, TREND].map((id) => scanSecretsAndPii(id).length)).toEqual([1, 1, 1]);
    const data = {
      decision: "approved",
      lessonFingerprint: DIGEST,
      lessonId: LESSON,
      artifact: { sha256: DIGEST, id: `sha256-${DIGEST}` },
      sourceIds: [TREND, `sha256:${DIGEST}`],
      seen: { [DIGEST]: 2 },
    };
    const screened = screenData(data);
    expect(screened.content.data).toEqual(data);
    expect([screened.verdict, screened.findings]).toEqual(["clean", []]);
  });

  it("no digest of 3000 is changed", () => {
    const digests = Array.from({ length: 3000 }, (_, n) =>
      createHash("sha256").update(`lesson ${n}`).digest("hex"),
    );
    expect(screenData({ digests }).content.data).toEqual({ digests });
    const lessonIds = digests.map((digest) => `lesson-${digest.slice(0, 24)}`);
    expect(screenData({ lessonIds }).content.data).toEqual({ lessonIds });
  });

  it("is kept in the metadata of a learned lesson too, and a card number beside it is masked", () => {
    const metadata = {
      trendFingerprint: DIGEST,
      trendId: TREND,
      sourceTraceIds: [LESSON],
      note: `card ${CARDS[1]}`,
    };
    const saved = screenLearningItemWrite(undefined, {
      agentId: "a",
      scope: "agent",
      content: "retry once",
      metadata,
    });
    expect(saved.metadata).toMatchObject({ ...metadata, note: `card ${LABEL}` });
    const ids = { trendFingerprint: DIGEST, trendId: TREND, sourceTraceIds: [LESSON] };
    const onlyIds = screenLearningItemWrite(undefined, {
      agentId: "a",
      scope: "agent",
      content: "retry once",
      metadata: ids,
    });
    expect(onlyIds.metadata).toEqual(ids); // and no block says that something was masked
  });
});

describe("a caller's own gate decides about the metadata of a learned lesson", () => {
  const WALLET = `${"ab12".repeat(15)}cdef`; // 64 hex characters without a run of digits
  const HEX = /[0-9a-f]{64}/g;
  const MASK = "[WALLET KEY]";
  const answer = (
    text: string,
    detector: string | undefined,
    blocked: boolean,
  ): MemoryWriteScreenResult => ({
    verdict: detector === undefined ? "clean" : "flagged",
    blocked,
    blockedBy: blocked ? ["own.wallet"] : [],
    findings:
      detector === undefined ? [] : [{ detector, class: "secret", redactedPreview: "64 hex" }],
    contradictions: [],
    content: { text },
    guardMetadata: {},
  });
  /** Reads text only, as a gate written for a learning store may: such a store never handed one anything else. */
  const own = (screenText: (text: string) => MemoryWriteScreenResult): MemoryWriteGate => ({
    screen: ({ content }) => screenText(content.text!),
  });
  const masking = (detector: string) =>
    own((text) => {
      const masked = text.replace(HEX, MASK);
      return answer(masked, masked === text ? undefined : detector, false);
    });
  const save = (writeGate: MemoryWriteGate, metadata: JsonObject) => {
    const item = { agentId: "a", scope: "agent" as const, content: "retry once", metadata };
    const { memoryGuard: _guard, ...stored } = screenLearningItemWrite(writeGate, item).metadata!;
    return stored;
  };

  it.each([WALLET, DIGEST])("one that masks a value of 64 hex characters: %s", (key) => {
    for (const writeGate of [masking("own.wallet"), masking("pii.credit-card")]) {
      expect(save(writeGate, { wallet: key })).toEqual({ wallet: MASK });
      expect(save(writeGate, { wallets: [key, "x"] })).toEqual({ wallets: [MASK, "x"] });
    }
  });

  it.each([WALLET, DIGEST])("one that refuses a value of 64 hex characters: %s", (key) => {
    const refusing = own((text) =>
      text.search(HEX) < 0 ? answer(text, undefined, false) : answer(text, "own.wallet", true),
    );
    expect(save(refusing, { wallet: key, note: "x" })).toEqual({ note: "x" });
    expect(save(refusing, { wallets: [key, "x"] })).toEqual({ wallets: ["x"] });
  });

  it("one that masks more than the default gate, with no finding of its own", () => {
    const wrapped: MemoryWriteGate = {
      screen: (candidate) => {
        const screened = gate.screen(candidate);
        const text = candidate.content.text!.replace(HEX, MASK);
        return text === candidate.content.text
          ? screened
          : { ...screened, content: { ...screened.content, text } };
      },
    };
    expect(save(wrapped, { wallet: DIGEST })).toEqual({ wallet: MASK });
    expect(save(wrapped, { wallets: [DIGEST] })).toEqual({ wallets: [MASK] });
    expect(save(wrapped, { lessonId: LESSON })).toEqual({ lessonId: LESSON }); // only its digits were masked
  });

  it("one that masks the digits of an id as the default gate does, and finds something else or more", () => {
    const finding = (detector: string) => ({
      detector,
      class: "pii" as const,
      redactedPreview: "digits",
    });
    const reporting = (...detectors: string[]): MemoryWriteGate => ({
      screen: (candidate) => {
        const screened = gate.screen(candidate);
        return screened.findings.length === 0
          ? screened
          : { ...screened, findings: detectors.map(finding) };
      },
    });
    const masked = gate.screen({ scope, content: { text: LESSON } }).content.text;
    for (const writeGate of [
      reporting("own.customer-number"),
      reporting("pii.credit-card", "pii.credit-card"),
      reporting("pii.credit-card", "own.customer-number"),
    ]) {
      expect(save(writeGate, { source: LESSON })).toEqual({ source: masked });
      expect(save(writeGate, { sources: [LESSON] })).toEqual({ sources: [masked] });
    }
    expect(save(reporting("pii.credit-card"), { source: LESSON })).toEqual({ source: LESSON });
  });
});

describe("what is still masked", () => {
  it("every card number in text, also beside an id, in brackets, or as a digest in a sentence", () => {
    for (const card of CARDS) {
      for (const text of [
        card,
        `card ${card}`,
        `(${card})`,
        `[${card}]`,
        `"${card}"`,
        `${LESSON.slice(0, 10)}x ${card}`,
        `${card}, lesson 7`,
        `id:${card}`,
      ]) {
        expect(gate.screen({ scope, content: { text } }).content.text).toBe(
          text.replace(card, LABEL),
        );
      }
    }
    for (const text of [DIGEST, LESSON, `lesson ${DIGEST} approved`, `see sha256:${DIGEST}`]) {
      expect(gate.screen({ scope, content: { text } }).content.text).toContain(LABEL);
    }
  });

  it("every card number in a data field, whatever the field is called", () => {
    for (const card of CARDS) {
      for (const value of [
        card,
        `visa_${card}`,
        `${LESSON} ${card}`,
        `${card}, ${DIGEST}`,
        `(${card})`,
      ]) {
        for (const field of ["note", "customerId", "id", "sha256", "fingerprint"]) {
          const stored = (screenData({ [field]: value, ids: [value] }).content.data ??
            {}) as JsonObject;
          expect([field, value, stored[field], (stored.ids as string[])[0]]).toEqual([
            field,
            value,
            expect.stringContaining(LABEL),
            expect.stringContaining(LABEL),
          ]);
          expect(JSON.stringify(stored)).not.toContain(card);
        }
      }
      expect(
        JSON.stringify(screenData({ [card]: 1, [`visa_${card}`]: 1 }).content.data),
      ).not.toContain(card);
    }
  });

  it("a value that is only like an id: a card behind the word, another word, another length, or more than the id", () => {
    for (const value of [
      "cus_4111111111111111abcdabcd",
      "4111111111111111abcdabcd",
      "trace_trend_group_4111111111111111",
      "trace_trend_group_4111111111111111ab",
      `order-${LESSON.slice(7)}`,
      `acct_4111111111111111_${LESSON.slice(7)}`,
      `${DIGEST}ab`,
      `see ${LESSON}`,
      DIGEST.toUpperCase(),
    ]) {
      for (const field of ["note", "customerId", "lessonId", "fingerprint"]) {
        expect([
          field,
          value,
          isProgramId(value),
          screenData({ [field]: value }).content.data?.[field],
        ]).toEqual([field, value, false, expect.stringContaining(LABEL)]);
      }
    }
  });

  it("only the card check is left out: another detector still reads the id", () => {
    const strict = createMemoryWriteGate({
      extraDetectors: [
        {
          id: "custom.digest",
          class: "secret",
          scan: (text) =>
            text === DIGEST
              ? [
                  {
                    detector: "custom.digest",
                    class: "secret",
                    span: { start: 0, end: text.length },
                    redactedPreview: "x",
                  },
                ]
              : [],
        },
      ],
    });
    expect(strict.screen({ scope, content: { data: { fingerprint: DIGEST } } }).blockedBy).toEqual([
      "custom.digest",
    ]);
  });
});
