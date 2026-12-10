import { describe, expect, it } from "vitest";
import {
  OMEGA_MENTORSHIP_PROTOCOL,
  defaultMentorshipDistiller,
  designCurriculum,
  distillLesson,
  isMentorshipSkillCandidate,
  selectTeacher,
  type DesignCurriculumOptions,
  type DistillLessonInput,
  type MentorshipDistiller,
  type MentorshipDistillResult,
  type MentorshipSkillCandidate,
  type MentorshipTeacher,
  type MentorshipTeacherDemonstration
} from "./mentorship.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AT = "2026-06-13T00:00:00.000Z";

const TEACHERS: MentorshipTeacher[] = [
  { teacherId: "teacher-alice", teacherLabel: "Alice (Logic)", specialization: "logical-reasoning", competenceScore: 0.95 },
  { teacherId: "teacher-bob", teacherLabel: "Bob (Logic-junior)", specialization: "logical-reasoning", competenceScore: 0.72 },
  { teacherId: "teacher-carol", teacherLabel: "Carol (Code)", specialization: "code-generation", competenceScore: 0.88 },
  { teacherId: "teacher-dave", teacherLabel: "Dave (Code-senior)", specialization: "code-generation", competenceScore: 0.92 },
  { teacherId: "teacher-erin", teacherLabel: "Erin (Planning)", specialization: "planning", competenceScore: 0.80 }
];

const DEMO_FULL: MentorshipTeacherDemonstration = {
  teacherId: "teacher-alice",
  teacherLabel: "Alice (Logic)",
  ability: "logical-reasoning",
  steps: [
    { step: 1, action: "identify-premises", teachingPoint: "Always write out every premise explicitly before inferring.", input: { text: "All A are B. X is A." } },
    { step: 2, action: "apply-modus-ponens", teachingPoint: "Modus ponens: if P→Q and P, then Q.", input: { rule: "P→Q, P" }, output: { conclusion: "Q" } },
    { step: 3, action: "verify-conclusion", teachingPoint: "Check the conclusion against all premises to catch errors.", output: { valid: true } }
  ],
  explanation: "A structured three-step approach to formal logical inference.",
  targetLevel: 0.7
};

const DEMO_SPARSE: MentorshipTeacherDemonstration = {
  teacherId: "teacher-bob",
  ability: "logical-reasoning",
  steps: [
    { step: 1, action: "read-problem" },
    { step: 2, action: "write-answer" }
  ]
  // no teachingPoints, no explanation
};

const DEMO_EMPTY: MentorshipTeacherDemonstration = {
  teacherId: "teacher-alice",
  ability: "logical-reasoning",
  steps: [],
  explanation: "Explanation only."
};

// ---------------------------------------------------------------------------
// selectTeacher — comparative advantage
// ---------------------------------------------------------------------------

describe("selectTeacher — comparative advantage", () => {
  it("returns the teacher with the highest competenceScore for the requested ability", () => {
    const best = selectTeacher("logical-reasoning", TEACHERS);
    expect(best?.teacherId).toBe("teacher-alice"); // 0.95 > 0.72
  });

  it("does NOT return a generalist — only specialists for the exact ability match", () => {
    const best = selectTeacher("logical-reasoning", TEACHERS);
    // Carol (code-generation, 0.88) must NOT be returned even though her score > teacher-bob
    expect(best?.specialization).toBe("logical-reasoning");
    expect(best?.teacherId).not.toBe("teacher-carol");
    expect(best?.teacherId).not.toBe("teacher-dave");
  });

  it("picks code-generation specialist (dave, 0.92) over the lower-scoring specialist (carol, 0.88)", () => {
    const best = selectTeacher("code-generation", TEACHERS);
    expect(best?.teacherId).toBe("teacher-dave"); // 0.92 > 0.88
  });

  it("returns the single available teacher when no competition exists", () => {
    const best = selectTeacher("planning", TEACHERS);
    expect(best?.teacherId).toBe("teacher-erin");
  });

  it("returns undefined when no teacher specializes in the ability", () => {
    const best = selectTeacher("quantum-physics", TEACHERS);
    expect(best).toBeUndefined();
  });

  it("returns undefined for an empty pool", () => {
    expect(selectTeacher("logical-reasoning", [])).toBeUndefined();
  });

  it("tie-break by teacherId (lexicographically smaller wins, for determinism)", () => {
    const tiedTeachers: MentorshipTeacher[] = [
      { teacherId: "teacher-z", specialization: "math", competenceScore: 0.8 },
      { teacherId: "teacher-a", specialization: "math", competenceScore: 0.8 }
    ];
    const best = selectTeacher("math", tiedTeachers);
    expect(best?.teacherId).toBe("teacher-a");
  });

  it("is deterministic: same pool same ability always yields same teacher", () => {
    const a = selectTeacher("logical-reasoning", TEACHERS);
    const b = selectTeacher("logical-reasoning", TEACHERS);
    expect(a?.teacherId).toBe(b?.teacherId);
  });
});

// ---------------------------------------------------------------------------
// designCurriculum — progressive sequencing at the student's frontier
// ---------------------------------------------------------------------------

describe("designCurriculum — progressive frontier sequencing", () => {
  it("returns a curriculum with the correct ability and protocol", () => {
    const c = designCurriculum("logical-reasoning", 0.2, "teacher-alice", { at: AT });
    expect(c.ability).toBe("logical-reasoning");
    expect(c.protocol).toBe(OMEGA_MENTORSHIP_PROTOCOL);
  });

  it("curriculum records the studentLevel that was used", () => {
    const c = designCurriculum("logical-reasoning", 0.3, "teacher-alice", { at: AT });
    expect(c.studentLevel).toBe(0.3);
  });

  it("curriculum designedAt matches injected at", () => {
    const c = designCurriculum("logical-reasoning", 0.2, "teacher-alice", { at: AT });
    expect(c.designedAt).toBe(AT);
  });

  it("generates the requested number of lessons (default 5)", () => {
    const c = designCurriculum("logical-reasoning", 0.1, "teacher-alice", { at: AT });
    expect(c.lessons).toHaveLength(5);
  });

  it("generates the requested number of lessons when lessonCount is set", () => {
    const opts: DesignCurriculumOptions & { at: string } = { lessonCount: 3, at: AT };
    const c = designCurriculum("logical-reasoning", 0.1, "teacher-alice", opts);
    expect(c.lessons).toHaveLength(3);
  });

  it("lessons are ordered by index 1 → N", () => {
    const c = designCurriculum("logical-reasoning", 0.1, "teacher-alice", { at: AT });
    const indices = c.lessons.map((l) => l.index);
    expect(indices).toEqual([1, 2, 3, 4, 5]);
  });

  it("lessons are in monotonically non-decreasing difficulty order (easy → hard)", () => {
    const c = designCurriculum("logical-reasoning", 0.1, "teacher-alice", { at: AT, lessonCount: 5 });
    const difficulties = c.lessons.map((l) => l.difficulty);
    for (let i = 1; i < difficulties.length; i++) {
      expect(difficulties[i]!).toBeGreaterThanOrEqual(difficulties[i - 1]!);
    }
  });

  it("lessons are in monotonically non-decreasing targetLevel order", () => {
    const c = designCurriculum("logical-reasoning", 0.2, "teacher-alice", { at: AT });
    const levels = c.lessons.map((l) => l.targetLevel);
    for (let i = 1; i < levels.length; i++) {
      expect(levels[i]!).toBeGreaterThanOrEqual(levels[i - 1]!);
    }
  });

  it("a BEGINNER (level=0.1) gets easier (lower targetLevel) first lesson than an ADVANCED student (level=0.6)", () => {
    const beginner = designCurriculum("logical-reasoning", 0.1, "teacher-alice", { at: AT });
    const advanced = designCurriculum("logical-reasoning", 0.6, "teacher-alice", { at: AT });
    expect(beginner.lessons[0]!.targetLevel).toBeLessThan(advanced.lessons[0]!.targetLevel);
  });

  it("a BEGINNER (level=0.0) first lesson is harder than the student's current level (pushes forward)", () => {
    const c = designCurriculum("logical-reasoning", 0.0, "teacher-alice", { at: AT });
    expect(c.lessons[0]!.targetLevel).toBeGreaterThan(0.0);
  });

  it("an ADVANCED student (level=0.9) still gets a valid curriculum (lessons proceed toward 1.0)", () => {
    const c = designCurriculum("logical-reasoning", 0.9, "teacher-alice", { at: AT, lessonCount: 3 });
    expect(c.lessons).toHaveLength(3);
    expect(c.lessons.every((l) => l.targetLevel >= 0.9 && l.targetLevel <= 1.0)).toBe(true);
  });

  it("all lessons carry the ability and 'mentorship' tags", () => {
    const c = designCurriculum("logical-reasoning", 0.2, "teacher-alice", { at: AT });
    for (const lesson of c.lessons) {
      expect(lesson.tags).toContain("mentorship");
      expect(lesson.tags).toContain("logical-reasoning");
    }
  });

  it("all targetLevels are within [0, 1]", () => {
    const c = designCurriculum("logical-reasoning", 0.5, "teacher-alice", { at: AT });
    for (const lesson of c.lessons) {
      expect(lesson.targetLevel).toBeGreaterThanOrEqual(0);
      expect(lesson.targetLevel).toBeLessThanOrEqual(1);
    }
  });

  it("all difficulty values are within [0, 1]", () => {
    const c = designCurriculum("logical-reasoning", 0.2, "teacher-alice", { at: AT });
    for (const lesson of c.lessons) {
      expect(lesson.difficulty).toBeGreaterThanOrEqual(0);
      expect(lesson.difficulty).toBeLessThanOrEqual(1);
    }
  });

  it("records teacherId in the curriculum when provided", () => {
    const c = designCurriculum("logical-reasoning", 0.2, "teacher-alice", { at: AT });
    expect(c.teacherId).toBe("teacher-alice");
  });

  it("teacherId is absent when not provided (exactOptionalPropertyTypes: true)", () => {
    const c = designCurriculum("logical-reasoning", 0.2, undefined, { at: AT });
    expect(c.teacherId).toBeUndefined();
  });

  it("is deterministic: same inputs yield same curriculum", () => {
    const opts = { lessonCount: 5, at: AT } as const;
    const a = designCurriculum("logical-reasoning", 0.3, "teacher-alice", opts);
    const b = designCurriculum("logical-reasoning", 0.3, "teacher-alice", opts);
    expect(a.lessons.map((l) => l.targetLevel)).toEqual(b.lessons.map((l) => l.targetLevel));
    expect(a.lessons.map((l) => l.difficulty)).toEqual(b.lessons.map((l) => l.difficulty));
    expect(a.lessons.map((l) => l.instruction)).toEqual(b.lessons.map((l) => l.instruction));
  });
});

// ---------------------------------------------------------------------------
// distillLesson — directed distillation into a governed proposal
// ---------------------------------------------------------------------------

describe("distillLesson — student skill candidate (directed distillation)", () => {
  it("returns a candidate from a full demonstration", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate).not.toBeUndefined();
  });

  it("candidate has status 'proposal' (never auto-adopted)", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.status).toBe("proposal");
  });

  it("candidate provenance.source is 'mentorship' (not imitation)", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.provenance.source).toBe("mentorship");
  });

  it("candidate provenance carries the correct teacherId", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.provenance.teacherId).toBe("teacher-alice");
  });

  it("candidate provenance carries the ability", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.provenance.ability).toBe("logical-reasoning");
  });

  it("candidate provenance.protocol equals OMEGA_MENTORSHIP_PROTOCOL", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.provenance.protocol).toBe(OMEGA_MENTORSHIP_PROTOCOL);
  });

  it("candidate has a unique id with prefix 'mtc_'", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.id).toMatch(/^mtc_/);
  });

  it("candidate createdAt matches the injected at", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.createdAt).toBe(AT);
  });

  it("candidate tags include 'mentorship', 'directed-teaching', ability, and teacherId", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.tags).toContain("mentorship");
    expect(candidate?.tags).toContain("directed-teaching");
    expect(candidate?.tags).toContain("logical-reasoning");
    expect(candidate?.tags).toContain("teacher-alice");
  });

  it("candidate tags include extraTags when provided", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, extraTags: ["phase-1", "org-acme"] });
    expect(candidate?.tags).toContain("phase-1");
    expect(candidate?.tags).toContain("org-acme");
  });

  it("candidate confidence is within [0, 1]", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.confidence).toBeGreaterThan(0);
    expect(candidate?.confidence).toBeLessThanOrEqual(1);
  });

  it("candidate lessonContent is non-empty", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(typeof candidate?.lessonContent).toBe("string");
    expect((candidate?.lessonContent ?? "").length).toBeGreaterThan(0);
  });

  it("candidate keySummary is non-empty", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(typeof candidate?.keySummary).toBe("string");
    expect((candidate?.keySummary ?? "").length).toBeGreaterThan(0);
  });

  it("candidate evidence carries stepCount and teacherId", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.evidence.stepCount).toBe(3);
    expect(candidate?.evidence.teacherId).toBe("teacher-alice");
  });

  it("is deterministic: same inputs produce same lessonContent + keySummary + confidence", () => {
    const input: DistillLessonInput = { demonstration: DEMO_FULL, at: AT };
    const a = distillLesson(input);
    const b = distillLesson(input);
    expect(a?.lessonContent).toBe(b?.lessonContent);
    expect(a?.keySummary).toBe(b?.keySummary);
    expect(a?.confidence).toBe(b?.confidence);
  });

  it("metadata is attached when provided", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, metadata: { runId: "r1", orgId: "org-2" } });
    expect(candidate?.metadata?.runId).toBe("r1");
    expect(candidate?.metadata?.orgId).toBe("org-2");
  });

  it("metadata is absent when not provided", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.metadata).toBeUndefined();
  });

  it("two candidates from the same demonstration get DIFFERENT ids (unique per call)", () => {
    const a = distillLesson({ demonstration: DEMO_FULL, at: AT });
    const b = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(a?.id).not.toBe(b?.id);
  });
});

// ---------------------------------------------------------------------------
// distillLesson — discernment gate (fail-closed governance)
// ---------------------------------------------------------------------------

describe("distillLesson — discernment gate", () => {
  it("returns the candidate when gate returns true", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, discernmentGate: () => true });
    expect(candidate).not.toBeUndefined();
  });

  it("returns undefined when gate returns false (fail-closed)", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, discernmentGate: () => false });
    expect(candidate).toBeUndefined();
  });

  it("gate receives the full candidate including provenance", () => {
    let captured: MentorshipSkillCandidate | undefined;
    distillLesson({
      demonstration: DEMO_FULL,
      at: AT,
      discernmentGate: (c) => {
        captured = c;
        return true;
      }
    });
    expect(captured?.provenance.source).toBe("mentorship");
    expect(captured?.provenance.teacherId).toBe("teacher-alice");
    expect(captured?.provenance.ability).toBe("logical-reasoning");
  });

  it("gate can reject low-confidence candidates (sparse demo has lower confidence)", () => {
    // SPARSE demo (no teaching points) → low confidence
    const candidate = distillLesson({
      demonstration: DEMO_SPARSE,
      at: AT,
      discernmentGate: (c) => c.confidence >= 0.95 // high threshold
    });
    // density = 0 → confidence = 0.6, which is below 0.95 → gate rejects
    expect(candidate).toBeUndefined();
  });

  it("full demo with teaching points passes a moderate confidence gate", () => {
    const candidate = distillLesson({
      demonstration: DEMO_FULL,
      at: AT,
      discernmentGate: (c) => c.confidence >= 0.7 // DEMO_FULL has density=1.0 → confidence=0.95
    });
    expect(candidate).not.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// distillLesson — injected model-based distiller
// ---------------------------------------------------------------------------

describe("distillLesson — injected distiller", () => {
  const modelDistiller: MentorshipDistiller = {
    distill(demo: MentorshipTeacherDemonstration): MentorshipDistillResult {
      return {
        lessonContent: `MODEL_LESSON:${demo.ability}`,
        keySummary: `MODEL_SUMMARY:${demo.ability}`,
        confidence: 0.99,
        evidence: { source: "model-injected" }
      };
    }
  };

  it("uses injected distiller's lessonContent", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, distiller: modelDistiller });
    expect(candidate?.lessonContent).toBe("MODEL_LESSON:logical-reasoning");
  });

  it("uses injected distiller's keySummary", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, distiller: modelDistiller });
    expect(candidate?.keySummary).toBe("MODEL_SUMMARY:logical-reasoning");
  });

  it("uses injected distiller's confidence", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, distiller: modelDistiller });
    expect(candidate?.confidence).toBe(0.99);
  });

  it("provenance.source is still 'mentorship' with injected distiller", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, distiller: modelDistiller });
    expect(candidate?.provenance.source).toBe("mentorship");
  });

  it("provenance.teacherId is still from the demonstration, not the distiller", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT, distiller: modelDistiller });
    expect(candidate?.provenance.teacherId).toBe("teacher-alice");
  });
});

// ---------------------------------------------------------------------------
// defaultMentorshipDistiller — standalone unit tests
// ---------------------------------------------------------------------------

describe("defaultMentorshipDistiller", () => {
  it("produces a lessonContent containing the teacherId and ability", () => {
    const result = defaultMentorshipDistiller.distill(DEMO_FULL);
    expect(result.lessonContent).toContain("teacher-alice");
    expect(result.lessonContent).toContain("logical-reasoning");
  });

  it("produces a lessonContent containing the teaching points (the directed-teaching signal)", () => {
    const result = defaultMentorshipDistiller.distill(DEMO_FULL);
    expect(result.lessonContent).toContain("write out every premise");
    expect(result.lessonContent).toContain("Modus ponens");
  });

  it("includes the teacher's explanation in lessonContent when present", () => {
    const result = defaultMentorshipDistiller.distill(DEMO_FULL);
    expect(result.lessonContent).toContain("structured three-step approach");
  });

  it("FULL demo (all steps with teachingPoints) yields HIGHER confidence than SPARSE (no teachingPoints)", () => {
    const full = defaultMentorshipDistiller.distill(DEMO_FULL);
    const sparse = defaultMentorshipDistiller.distill(DEMO_SPARSE);
    expect(full.confidence).toBeGreaterThan(sparse.confidence);
  });

  it("confidence floor (0.6) on a demo with no teaching points is higher than imitation floor (0.55)", () => {
    // The base confidence for directed teaching (0.6) > imitation base (0.55) by design.
    const result = defaultMentorshipDistiller.distill(DEMO_SPARSE);
    expect(result.confidence).toBeGreaterThanOrEqual(0.6);
  });

  it("confidence is capped at 0.95 even for a perfect demo", () => {
    const result = defaultMentorshipDistiller.distill(DEMO_FULL);
    expect(result.confidence).toBeLessThanOrEqual(0.95);
  });

  it("handles a zero-step demo without throwing", () => {
    const result = defaultMentorshipDistiller.distill(DEMO_EMPTY);
    expect(typeof result.lessonContent).toBe("string");
    expect(result.lessonContent.length).toBeGreaterThan(0);
    expect(result.confidence).toBeGreaterThan(0);
  });

  it("is deterministic across two calls", () => {
    const a = defaultMentorshipDistiller.distill(DEMO_FULL);
    const b = defaultMentorshipDistiller.distill(DEMO_FULL);
    expect(a.lessonContent).toBe(b.lessonContent);
    expect(a.keySummary).toBe(b.keySummary);
    expect(a.confidence).toBe(b.confidence);
  });

  it("evidence records stepCount, teachingPointCount, and ability", () => {
    const result = defaultMentorshipDistiller.distill(DEMO_FULL);
    expect(result.evidence?.stepCount).toBe(3);
    expect(result.evidence?.teachingPointCount).toBe(3);
    expect(result.evidence?.ability).toBe("logical-reasoning");
  });
});

// ---------------------------------------------------------------------------
// Contrast with imitation (social-learning): provenance distinguishes teaching from observing
// ---------------------------------------------------------------------------

describe("Mentorship vs. imitation — provenance distinguishes directed teaching from undirected observation", () => {
  it("mentorship candidate source is 'mentorship', not 'imitation'", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.provenance.source).toBe("mentorship");
    expect(candidate?.provenance.source).not.toBe("imitation");
  });

  it("mentorship candidate carries ability in provenance (social-learning does not)", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.provenance.ability).toBe("logical-reasoning");
  });

  it("mentorship candidate carries directed-teaching tag (social-learning carries 'imitation' tag)", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(candidate?.tags).toContain("directed-teaching");
    expect(candidate?.tags).not.toContain("imitation");
  });

  it("mentorship does not have an input trace outcome gate (teaching is not gated on a success outcome)", () => {
    // A sparse demo with no teaching points still produces a candidate (the gate is the discernmentGate, not an outcome flag).
    const candidate = distillLesson({ demonstration: DEMO_SPARSE, at: AT });
    expect(candidate).not.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// isMentorshipSkillCandidate type guard
// ---------------------------------------------------------------------------

describe("isMentorshipSkillCandidate", () => {
  it("returns true for a valid candidate", () => {
    const candidate = distillLesson({ demonstration: DEMO_FULL, at: AT });
    expect(isMentorshipSkillCandidate(candidate)).toBe(true);
  });

  it("returns false for undefined", () => {
    expect(isMentorshipSkillCandidate(undefined)).toBe(false);
  });

  it("returns false for a plain object missing provenance", () => {
    expect(isMentorshipSkillCandidate({ id: "x", status: "proposal" })).toBe(false);
  });

  it("returns false for an imitation candidate (wrong source)", () => {
    const fakeImitation = { id: "slc_x", status: "proposal", provenance: { source: "imitation", protocol: OMEGA_MENTORSHIP_PROTOCOL } };
    expect(isMentorshipSkillCandidate(fakeImitation)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("OMEGA_MENTORSHIP_PROTOCOL constant", () => {
  it("equals 'omega-mentorship/v0'", () => {
    expect(OMEGA_MENTORSHIP_PROTOCOL).toBe("omega-mentorship/v0");
  });
});
