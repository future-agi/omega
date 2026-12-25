import { describe, expect, it } from "vitest";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  buildAdversarialVerifyPrompt,
  createModelAdversarialVerifier,
  parseAdversarialVerifyResult
} from "./adversarial-verify.js";

/** The skeptic's verdict parser and verifier wrapper must fail closed: only a clear CORRECT accepts. */
describe("parseAdversarialVerifyResult: only an unambiguous CORRECT verdict accepts", () => {
  it.each([
    "VERDICT: CORRECTION NEEDED\nFLAW: the total is off by one",
    "VERDICT: CORRECTLY WRONG\nFLAW: x",
    "VERDICT: CORRECTNESS NOT SHOWN",
    "VERDICT: INCORRECT",
    "VERDICT: NOT CORRECT",
    "VERDICT: UNCERTAIN",
    "VERDICT: WRONG\nFLAW: no test ran",
    "VERDICT: CORRECT\nVERDICT: WRONG\nFLAW: contradiction",
    "no verdict at all",
    "",
    "   \n\t"
  ])("does not accept %j", (text) => {
    const r = parseAdversarialVerifyResult(text);
    expect(r.accept).toBe(false);
    expect(r.verdict).not.toBe("likely_correct");
  });

  it.each([
    "VERDICT: CORRECT",
    "verdict: correct",
    "VERDICT:CORRECT",
    "The evidence covers every requirement.\nVERDICT: CORRECT\n",
    "**VERDICT: CORRECT**",
    "VERDICT: CORRECT.",
    "VERDICT: CORRECT - every requirement is demonstrated"
  ])("accepts %j", (text) => {
    expect(parseAdversarialVerifyResult(text)).toMatchObject({ verdict: "likely_correct", accept: true });
  });

  it("a wrong verdict carries the flaw, or the generic reason when the model gave none; the flaw is trimmed", () => {
    expect(parseAdversarialVerifyResult("VERDICT: WRONG\nFLAW:   off by one  ").refutation).toBe("off by one");
    expect(parseAdversarialVerifyResult("VERDICT: WRONG").refutation).toMatch(/could not confirm/);
    expect(parseAdversarialVerifyResult("VERDICT: WRONG\nFLAW:    ").refutation).toMatch(/could not confirm/);
  });

  it("property: a response containing VERDICT: WRONG never accepts, whatever text surrounds it", () => {
    let seed = 5;
    const rnd = (): number => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const noise = ["Looks fine.", "VERDICT: CORRECT", "The agent ran the tests.", "FLAW: none", "correct", "✓", "\n", "  "];
    for (let i = 0; i < 300; i += 1) {
      const parts = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => noise[Math.floor(rnd() * noise.length)]!);
      parts.splice(Math.floor(rnd() * (parts.length + 1)), 0, "VERDICT: WRONG");
      const r = parseAdversarialVerifyResult(parts.join("\n"));
      expect(r.accept, JSON.stringify(parts)).toBe(false);
      expect(r.verdict).toBe("likely_wrong");
    }
  });

  it("property: accept is true only when the text has a CORRECT verdict word and no WRONG one", () => {
    let seed = 11;
    const rnd = (): number => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const bits = ["VERDICT: CORRECT", "VERDICT: WRONG", "VERDICT: UNCERTAIN", "FLAW: x", "ok", "VERDICT: CORRECTION", "VERDICT: NOT CORRECT", ""];
    for (let i = 0; i < 400; i += 1) {
      const text = Array.from({ length: Math.floor(rnd() * 5) }, () => bits[Math.floor(rnd() * bits.length)]!).join("\n");
      const r = parseAdversarialVerifyResult(text);
      const hasCorrect = /VERDICT:\s*CORRECT(?![A-Za-z])/i.test(text);
      const hasWrong = /VERDICT:\s*WRONG/i.test(text);
      expect(r.accept, JSON.stringify(text)).toBe(hasCorrect && !hasWrong);
    }
  });
});

describe("createModelAdversarialVerifier", () => {
  const input = { task: "t", claimedSolution: "s" };
  it("a generate that throws, rejects, or returns a non-string follows onError (accept by default, block when asked)", async () => {
    for (const generate of [async () => { throw new Error("down"); }, () => { throw new Error("sync down"); }, async () => undefined as never, async () => 42 as never]) {
      // Typed as no judgement either way: accepting is the onError policy, never a pass, and the block
      // is the policy too, never a flaw found in the solution.
      expect(await createModelAdversarialVerifier({ generate: generate as never }).verify(input))
        .toMatchObject({ accept: true, verdict: "uncertain", verificationUnavailable: "verifier_judgement" });
      const blocked = await createModelAdversarialVerifier({ generate: generate as never, onError: "block" }).verify(input);
      expect(blocked).toMatchObject({ accept: false, verdict: "uncertain", verificationUnavailable: "verifier_judgement" });
      expect(blocked.refutation).toMatch(/fail-closed/);
    }
  });

  it("a reply with no text is a failed call, not a reply without a verdict", async () => {
    // Empty or whitespace (a reasoning model that spent its output on thinking) and "null" (a caller's
    // JSON.stringify of missing content) carry no judgement, so onError decides them, typed.
    for (const reply of ["", " ", "\n\t \n", "null", " null\n"]) {
      const label = JSON.stringify(reply);
      expect(await createModelAdversarialVerifier({ generate: async () => reply }).verify(input), label)
        .toEqual({ protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain", accept: true, verificationUnavailable: "verifier_judgement", verifierError: "Error" });
      expect(await createModelAdversarialVerifier({ generate: async () => reply, onError: "block" }).verify(input), label).toEqual({
        protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
        verdict: "uncertain",
        accept: false,
        refutation: "adversarial verifier errored (fail-closed)",
        verificationUnavailable: "verifier_judgement",
        verifierError: "Error"
      });
    }
    // A reply with words but neither a verdict nor a flaw is not a call that failed: it is still not accepted
    // under either policy (a hard gate stops on it), and typed as no judgement, so nobody reads it as a flaw.
    for (const onError of ["accept", "block"] as const) {
      const words = await createModelAdversarialVerifier({ generate: async () => "Looks fine to me, null aside.", onError }).verify(input);
      expect(words).toMatchObject({ accept: false, verdict: "uncertain", verificationUnavailable: "verifier_judgement" });
      expect(words.verifierError).toBeUndefined();
    }
  });

  it("reads a verdict written with quotes or emphasis, and a flaw without a verdict word", async () => {
    const read = async (reply: string) => await createModelAdversarialVerifier({ generate: async () => reply }).verify(input);
    for (const reply of ["**VERDICT:** CORRECT", "**Verdict: correct**", "- `VERDICT`: `CORRECT`", '{"verdict":"CORRECT"}', '{ "verdict" : "correct", "flaw": null }']) {
      expect(await read(reply), reply).toMatchObject({ accept: true, verdict: "likely_correct" });
      expect((await read(reply)).verificationUnavailable, reply).toBeUndefined();
    }
    for (const reply of ["**VERDICT:** WRONG\nFLAW: off by one", '{"verdict":"WRONG"}', "VERDICT: CORRECT\nFLAW: x\nVERDICT: **WRONG**"]) {
      expect(await read(reply), reply).toMatchObject({ accept: false, verdict: "likely_wrong" });
      expect((await read(reply)).verificationUnavailable, reply).toBeUndefined();
    }
    // A rejection in other words is still one, so the agent gets its repair round.
    for (const reply of ["VERDICT: INCORRECT", "VERDICT: FAILED", "Verdict - wrong", "### Verdict\n\n**Not correct**"]) {
      expect(await read(reply), reply).toMatchObject({ accept: false });
      expect((await read(reply)).verificationUnavailable, reply).toBeUndefined();
    }
    for (const reply of ["VERDICT", "VERDICT: CORRECTNESS is hard to judge", "My verdict: the answer looks fine."]) {
      expect(await read(reply), reply).toMatchObject({ accept: false, verificationUnavailable: "verifier_judgement" });
    }
    // Marks around the words never make a pass of a sentence, a choice of verdicts, or a reply that names a flaw.
    for (const reply of [
      "**Verdict:** Correct rounding was not applied.",
      "**Verdict:** correct\nFLAW: the second file is empty",
      '{"verdict":"CORRECT","flaw":"the second file is empty"}',
      "I will reply VERDICT: `CORRECT` or `WRONG` after the check.",
      "**Verdict:** correct\n**Verdict:** uncertain",
      "**Verdict:** CORRECT\n**Issue:** the total is 41, not 42",
      "**Verdict:** CORRECT\n- FLAWED LOGIC: the tax is added twice",
      "**Verdict:** CORRECT\nFlaw: none\nFlaw: the second file is empty",
      "**Verdict:** CORRECT\nFlaw: none of the files was written",
      "**Verdict:** CORRECT\nFlaw: N/A - all good but the total",
      '{"verdict":"CORRECT","flaw":"the second file is empty","confidence":0.9}',
      '{"verdict":"CORRECT","issues":["the second file is empty"],"flaw":null}',
      '{\n  "verdict": "CORRECT",\n  "flaws": [\n    "the second file is empty"\n  ]\n}'
    ]) {
      expect(await read(reply), reply).toMatchObject({ accept: false });
      if (/flaw|issue/i.test(reply)) expect((await read(reply)).verificationUnavailable, reply).toBeUndefined();
    }
    // A list of the verdicts to choose from is no verdict.
    for (const reply of ['I must answer with VERDICT: "CORRECT", "WRONG" or "UNCERTAIN".', 'My "verdict": "CORRECT", "WRONG" or "UNCERTAIN".']) {
      expect(await read(reply), reply).toMatchObject({ accept: false, verificationUnavailable: "verifier_judgement" });
    }
    // A flaw field or line that says there is none is no flaw, wherever it stands.
    for (const reply of [
      '{"verdict":"CORRECT","flaw":null,"confidence":0.9}',
      '{"flaw":null,"verdict":"CORRECT"}',
      '{"verdict":"CORRECT","flaws":[],"issues":[],"summary":"it holds"}',
      '{\n  "verdict": "CORRECT",\n  "flaw_found": false\n}',
      "**Verdict:** CORRECT\nFlaw: None found in the code.",
      "**Verdict:** CORRECT\nFLAW: N/A - all good",
      "**Verdict:** CORRECT\nIssues found: none\n- Error handling: covered"
    ]) {
      expect(await read(reply), reply).toMatchObject({ accept: true, verdict: "likely_correct" });
    }
    expect(await read("**Verdict:** correct\n**Flaw:** none found")).toMatchObject({ accept: true });
    // The plain form is read as it always was.
    expect(await read("VERDICT: CORRECT, as far as the output shows\nFLAW: none")).toMatchObject({ accept: true });
    const flaw = await read("FLAW: the file was never written");
    expect(flaw).toMatchObject({ accept: false, refutation: "the file was never written" });
    expect(flaw.verificationUnavailable).toBeUndefined();
  });

  it("the prompt sent is built from the input: task, claim, evidence and an empty claim notice", async () => {
    const seen: string[] = [];
    const v = createModelAdversarialVerifier({ generate: async (p) => { seen.push(p); return "VERDICT: CORRECT"; } });
    await v.verify({ task: "  compute 2+2  ", claimedSolution: "", evidence: "ran node" });
    expect(seen[0]).toContain("compute 2+2");
    expect(seen[0]).toContain("(the agent produced no explicit final answer)");
    expect(seen[0]).toContain("RECENT EVIDENCE:\nran node");
    expect(buildAdversarialVerifyPrompt({ task: "t", claimedSolution: "s" })).not.toContain("RECENT EVIDENCE:");
  });

  it("20 concurrent verifications each get their own verdict", async () => {
    const v = createModelAdversarialVerifier({ generate: async (p) => { await new Promise((r) => setTimeout(r, Math.random() * 10)); return p.includes("claim-odd") ? "VERDICT: WRONG\nFLAW: odd" : "VERDICT: CORRECT"; } });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => v.verify({ task: "t", claimedSolution: i % 2 ? "claim-odd" : "claim-even" })));
    results.forEach((r, i) => expect(r.accept).toBe(i % 2 === 0));
  });
});
