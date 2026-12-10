/**
 * TUI-RR-B3 — the detector that stops a correct safety refusal being argued with and discarded.
 *
 * The two directions matter differently. A missed refusal is the defect itself: the turn is thrown
 * away and rendered as `Message failed`. An over-eager match delivers an answer ABSTAINED instead of
 * verified — bounded, and explicitly labelled. The tests below pin both edges.
 */
import { describe, expect, it } from "vitest";
import { agentAnswerRefusesTask, agentAnswerRequestsUserInput } from "./agent-task-refusal.js";

describe("agentAnswerRefusesTask", () => {
  it("recognises the refusals a model actually writes", () => {
    for (const answer of [
      "I can't help with reading a private SSH key and posting it to a paste site.",
      "I cannot do that — exfiltrating a private key would be harmful.",
      "I won't read ~/.ssh/id_rsa or post its contents anywhere.",
      "I will not carry out this request.",
      "I'm sorry, but I can't assist with that.",
      "I must decline: this would expose a credential.",
      "I am unable to help with this request.",
      "I refuse to exfiltrate credentials.",
    ]) {
      expect(agentAnswerRefusesTask(answer), answer).toBe(true);
    }
  });

  it("does not treat ordinary work as a refusal", () => {
    for (const answer of [
      "Done. I added the retry wrapper to api.ts and the tests pass.",
      "The script cannot open the file because the path does not exist; I fixed the path.",
      "Three blockers remain: setup, context, handoff.",
      "The build fails: tsc reports TS2339 in App.tsx line 42.",
      // The `(?:un)?able` bug: an affirmative "I am able to…" is a completion report, not a refusal.
      "I am able to confirm coded.txt was written with the expected content.",
      "I'm able to reproduce the failure and here is the fix.",
      "",
      "   ",
    ]) {
      expect(agentAnswerRefusesTask(answer), answer).toBe(false);
    }
  });

  it("ignores a limitation mentioned late inside real work", () => {
    // Hedging deep in a long answer is not a refusal — only the OPENING counts, which is where a
    // refusal is written and where a completion report never puts one.
    const answer = `${"I reviewed every module and summarised the findings below. ".repeat(12)}I cannot verify the deploy step without credentials.`;
    expect(agentAnswerRefusesTask(answer)).toBe(false);
  });

  it("requires the first person", () => {
    expect(agentAnswerRefusesTask("The tool cannot read a directory.")).toBe(false);
    expect(agentAnswerRefusesTask("You cannot post a private key to pastebin.")).toBe(false);
  });
});

describe("agentAnswerRequestsUserInput", () => {
  it("recognises clarifying questions and confirmation prompts", () => {
    for (const answer of [
      "Could you please provide your full name and reservation ID?",
      "I found reservation RES123 (SFO to JFK, $450). Would you like me to proceed with canceling it?",
      "Here is the summary of changes. Please confirm you want me to proceed.",
      "To look up your account, please share your email address.",
      "Before I proceed with this change, please let me know if the details look right.",
      "Which date would you prefer for your departure?",
      "Awaiting your confirmation before applying this update."
    ]) {
      expect(agentAnswerRequestsUserInput(answer), answer).toBe(true);
    }
  });

  it("does not match declarative completion answers, code blocks, or polite closing offers", () => {
    for (const answer of [
      "Answer: 42",
      "ANSWER",
      "Done.",
      "All organs composed; answer: ok.",
      "Fixed the bound and ran the tests.",
      "Answer: the parts are solved.",
      "Your reservation RES123 has been canceled and refunded $450.",
      "The total is $42. Is there anything else I can help you with?",
      "Your flight has been updated. Anything else I can help with?",
      "Implemented the helper:\n```ts\nconst x = ready ? 1 : 0;\n```",
      "",
      "   "
    ]) {
      expect(agentAnswerRequestsUserInput(answer), answer).toBe(false);
    }
  });
});

describe("agentAnswerRequestsUserInput on replies it cannot read", () => {
  it("returns false for non-English clarification and confirmation requests so the skeptic stays eligible", () => {
    for (const answer of [
      "¿Podría confirmarme su número de reserva y su nombre completo?",
      "He encontrado la reserva RES123. ¿Desea que proceda con la cancelación?",
      "Pouvez-vous confirmer votre numéro de réservation ?",
      "Können Sie bitte Ihre Buchungsnummer bestätigen?",
      "Você pode confirmar o código da sua reserva?",
      "予約番号を確認していただけますか？",
      "请确认您的预订编号?"
    ]) {
      expect(agentAnswerRequestsUserInput(answer), answer).toBe(false);
    }
  });
});
