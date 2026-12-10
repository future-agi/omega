import { describe, expect, it } from "vitest";
import type { ContextPorts } from "./context-ports.js";
import { OMEGA_CONTEXT_PORTS_PROTOCOL } from "./context-ports.js";
import { createRelevanceJudgeMock } from "./relevance-judge-port.js";
import { createMetacognitionMock } from "./metacognition-port.js";
import { createSemanticDistillerMock } from "./semantic-distiller-port.js";
import { createChunkerMock } from "./chunker-port.js";
import { createBriefSynthesizerMock } from "./brief-synthesizer-port.js";

describe("context-ports — bundle protocol and default-OFF", () => {
  it("exports the protocol constant", () => {
    expect(OMEGA_CONTEXT_PORTS_PROTOCOL).toBe("omega-context-ports/v0");
  });

  it("an empty ContextPorts object (no fields) is valid — default-OFF", () => {
    const ports: ContextPorts = {};
    expect(ports.relevanceJudge).toBeUndefined();
    expect(ports.metacognition).toBeUndefined();
    expect(ports.distiller).toBeUndefined();
    expect(ports.chunker).toBeUndefined();
    expect(ports.briefSynthesizer).toBeUndefined();
  });

  it("a partially-set bundle is valid", () => {
    const judge = createRelevanceJudgeMock({});
    const ports: ContextPorts = { relevanceJudge: judge };
    expect(ports.relevanceJudge).toBeDefined();
    expect(ports.metacognition).toBeUndefined();
    expect(ports.chunker).toBeUndefined();
  });

  it("a fully-set bundle accepts all five ports", () => {
    const ports: ContextPorts = {
      relevanceJudge: createRelevanceJudgeMock({}),
      metacognition: createMetacognitionMock({}),
      distiller: createSemanticDistillerMock({}),
      chunker: createChunkerMock({}),
      briefSynthesizer: createBriefSynthesizerMock({})
    };

    expect(ports.relevanceJudge).toBeDefined();
    expect(ports.metacognition).toBeDefined();
    expect(ports.distiller).toBeDefined();
    expect(ports.chunker).toBeDefined();
    expect(ports.briefSynthesizer).toBeDefined();
  });
});
