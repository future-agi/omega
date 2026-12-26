import { describe, expect, it, vi } from "vitest";
import { runNamedTeam } from "./named-team.js";
import {
  type FormSocietyInput,
  formSociety,
  type SocietyCandidate,
  type SocietyRole,
} from "./society-emergence.js";
import { createLocalSeats, GIVEN_SEATS, LOCAL_SEATS } from "./society-local-seats.js";
import { deriveRosterRolesFromCandidates } from "./society-roster-roles.js";
import { createMockDecompositionProvider } from "./society-runtime.js";

const seatsOf = async (input: FormSocietyInput) => {
  const { bids: _bids, ...plan } = await formSociety({
    planId: "plan",
    createdAt: "now",
    ...input,
  });
  return plan;
};
const locally = (input: FormSocietyInput): FormSocietyInput =>
  ({ ...input, [LOCAL_SEATS]: true }) as FormSocietyInput;

/** A repeatable stand-in for Math.random. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

const WORDS =
  "review reviews reviewer code test tests writer writing legal contract release plan german french design numbers qa 42 1001".split(
    " ",
  );

function roster(size: number, below: (n: number) => number, longest: number): SocietyCandidate[] {
  const text = (most: number): string =>
    Array.from({ length: below(most + 1) }, () => WORDS[below(WORDS.length)]!).join(" ");
  return Array.from({ length: size }, (_, place) => ({
    id: below(3) === 0 ? `${text(2)}-${place}` : `m${place}`,
    name:
      below(8) === 0
        ? ""
        : below(8) === 0
          ? "陈伟"
          : `${text(3)}${below(6) === 0 ? "\u2028hidden" : ""}`,
    capabilities: below(10) === 0 ? "x" : text(longest),
  }));
}

describe("seats found without a bid for every role and member", () => {
  it("are the seats that a bid for every role and member gives", async () => {
    let spread = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const below = numbers(seed);
      const candidates = roster(1 + below(24), below, seed % 3 === 0 ? 60 : 8);
      const own = deriveRosterRolesFromCandidates(candidates);
      const other = [
        ...new Set(
          Array.from(
            { length: 1 + below(30) },
            () => `${WORDS[below(WORDS.length)]!} ${WORDS[below(WORDS.length)]!}`,
          ),
        ),
      ].map((name): SocietyRole => ({
        name,
        description: roster(1, below, 12)[0]!.capabilities,
        required: below(3) === 0,
      }));
      const input: FormSocietyInput = {
        goal: "Plan the release",
        candidates,
        roles: seed % 2 === 0 ? own : other,
        distinctMembers: seed % 5 !== 0,
        ...(seed % 7 === 0 ? { minimumFitScore: 45 } : {}),
      };
      const plan = await seatsOf(input);
      expect(await seatsOf(locally(input)), `seed ${seed}`).toEqual(plan);
      if (new Set(plan.assignments.map((seat) => seat.candidateId)).size > 1) spread += 1;
    }
    expect(spread).toBeGreaterThan(50);
  });

  it("keep to the rounding of the scorer when a role has more than 80 words", async () => {
    // 60 + 40 * 89/90 rounds to 100: the member that lacks one word ties with the one that has them all, and comes first.
    const words = Array.from({ length: 89 }, (_, i) => `w${100 + i}`).join(" ");
    const input: FormSocietyInput = {
      goal: "g",
      roles: [{ name: "lead", description: `${words} last` }],
      candidates: [
        { id: "a", name: "lead", capabilities: words },
        { id: "b", name: "lead", capabilities: `${words} last` },
      ],
    };
    const plan = await seatsOf(input);
    expect(plan.assignments).toMatchObject([{ candidateId: "a", fitScore: 100 }]);
    expect(await seatsOf(locally(input))).toEqual(plan);
  });

  it("refuse the same input", async () => {
    const twice = { id: "a", name: "A", capabilities: "x" };
    await expect(
      formSociety(
        locally({ goal: "g", candidates: [twice, twice], roles: [{ name: "r", description: "" }] }),
      ),
    ).rejects.toThrow("duplicate candidate id");
    expect(await seatsOf(locally({ goal: "g", candidates: [], roles: [] }))).toMatchObject({
      status: "blocked",
    });
  });

  const teams: Record<string, (place: number) => SocietyCandidate> = {
    "a name and a task of its own": (i) => ({
      id: `agent-${i}`,
      name: `Engineer ${1000 + i}`,
      capabilities: `Answers region ${i % 7} customers`,
    }),
    "one name and one task for all": (i) => ({
      id: `id-${1000 + i}`,
      name: "Reviewer",
      capabilities: "Reviews code and writes tests",
    }),
    "no word that counts": (i) => ({ id: `${i}`, name: `M${i % 10}`, capabilities: "x" }),
    "a task too long for its role": (i) => ({
      id: `agent-${i}`,
      name: `Engineer ${1000 + i}`,
      capabilities: Array.from(
        { length: 60 },
        (_, k) => WORDS[(i * 7 + k * 3) % WORDS.length]!,
      ).join(" "),
    }),
  };
  for (const [title, member] of Object.entries(teams)) {
    it(`take work in step with the members of a team: ${title}`, async () => {
      for (const size of [100, 1000, 4000]) {
        const candidates = Array.from({ length: size }, (_, place) => member(place));
        const roles = deriveRosterRolesFromCandidates(candidates);
        const seats = createLocalSeats(roles, candidates);
        const taken = new Set<string>();
        for (const role of roles) seats.pick(role);
        for (const role of roles) taken.add(seats.pick(role, taken)!.candidateId);
        expect(taken.size).toBe(size);
        expect(seats.comparisons()).toBeLessThanOrEqual(8 * size);
      }
    });
  }

  it("a named team reads a fixed number of texts for each member, whatever its size", async () => {
    const plan = [
      {
        id: "one",
        objective: "Write the plan",
        role: "implement",
        dependsOn: [],
        successCriterion: "a plan",
      },
      {
        id: "two",
        objective: "Review the plan",
        role: "review",
        dependsOn: ["one"],
        successCriterion: "a review",
      },
    ];
    // The scorer puts each text it reads in lower case first.
    const textsRead = async (size: number): Promise<number> => {
      const members = Array.from({ length: size }, (_, i) => ({
        id: `agent-${i}`,
        name: `Engineer ${1000 + i}`,
        capabilities: "Reviews code",
      }));
      const lowerCase = vi.spyOn(String.prototype, "toLowerCase");
      try {
        const result = await runNamedTeam("team", "Plan the release", {
          loadTeam: async (id) => ({ id, name: "Team", members }),
          planner: { decompositionProvider: createMockDecompositionProvider(plan) },
          executeMember: async () => "done",
        });
        const formed = result.trace.events.find(
          (event) => event.kind === "agent.society.formed",
        )?.society;
        expect(formed?.members.map((member) => member.endpoint.id)).toEqual(
          members.map(({ id }) => id),
        );
        return lowerCase.mock.calls.length / size;
      } finally {
        lowerCase.mockRestore();
      }
    };
    expect(await textsRead(200)).toBeLessThanOrEqual(await textsRead(20));
  });
});

describe("seats that the host gives", () => {
  const member = (id: string): SocietyCandidate => ({ id, name: id, capabilities: "explore" });
  const role = (name: string): SocietyRole => ({ name, description: name, required: true });
  const given = (seats: [string, string][], roles: string[], members: string[]) => {
    const generate = vi.fn(async () => ({ content: '{"score":50}' }));
    const input = {
      goal: "look up the shops",
      roles: roles.map(role),
      candidates: members.map(member),
      provider: { id: "asks", supports: ["text" as const], generate },
      [GIVEN_SEATS]: new Map(seats),
    };
    return { generate, plan: formSociety(input as unknown as FormSocietyInput) };
  };

  it("are taken as they are, and nobody is asked", async () => {
    // By their names the two would sit the other way round.
    const { generate, plan } = given(
      [
        ["b", "a"],
        ["a", "b"],
      ],
      ["a", "b"],
      ["a", "b"],
    );
    const { status, assignments, bids } = await plan;
    expect(status).toBe("formed");
    expect(assignments.map((seat) => [seat.roleName, seat.candidateId])).toEqual([
      ["a", "b"],
      ["b", "a"],
    ]);
    expect(bids).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it("are left alone by a team that has other roles, or not these members, or one member twice", async () => {
    for (const [seats, roles, members] of [
      [[["a", "a"]], ["a", "other"], ["a", "b"]],
      [[["a", "gone"]], ["a"], ["a"]],
      [
        [
          ["a", "a"],
          ["b", "a"],
        ],
        ["a", "b"],
        ["a", "b"],
      ],
    ] as [[string, string][], string[], string[]][]) {
      const { generate, plan } = given(seats, roles, members);
      await plan;
      expect(generate).toHaveBeenCalled();
    }
  });
});
