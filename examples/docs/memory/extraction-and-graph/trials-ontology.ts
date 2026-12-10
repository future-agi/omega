// A domain ontology for clinical trials, as data. Compile it once and pass it to extraction and to
// ingestion. The relation ids are the built-in ones, re-domained, plus the co-occurrence fallback.
import { compileMemoryOntology, type MemoryOntologySpec } from "@omega/memory";

export const TRIALS: MemoryOntologySpec = {
  id: "acme-clinical-trials", // (1)
  version: "0.3.0",
  entityTypes: [
    {
      id: "thing",
      label: "Thing",
      description: "Anything nameable.",
      surfaceKinds: ["proper", "quoted", "identifier", "url", "path", "tag"] // (2)
    },
    {
      id: "compound",
      label: "Compound",
      description: "An investigational compound or marketed drug.",
      parent: "thing",
      patterns: ["^[A-Z]{2,4}-\\d{3,5}$", "\\b(?:mab|nib|statin|cillin)\\b"], // (3)
      cues: ["dose", "dosed", "administered", "compound", "drug"] // (4)
    },
    {
      id: "cohort",
      label: "Cohort",
      description: "A trial arm or patient group.",
      parent: "thing",
      patterns: ["\\b(?:arm|cohort|placebo|control)\\b"],
      cues: ["enrolled", "randomised", "randomized"]
    }
  ],
  relationTypes: [
    {
      id: "co_occurs_with", // (5)
      label: "Co-occurs with",
      description: "Named in the same memory.",
      domain: ["*"],
      range: ["*"],
      symmetric: true
    },
    {
      id: "requires", // (6)
      label: "Requires",
      description: "A compound whose protocol needs a cohort.",
      domain: ["compound"],
      range: ["cohort"]
    }
  ]
};

export const trials = compileMemoryOntology(TRIALS); // (7)
