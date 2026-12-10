import { describe, expect, it } from "vitest";
import {
  HISTORICAL_SNAPSHOT_BOUNDARY_PROTOCOL,
  HISTORICAL_SNAPSHOT_MANIFEST_PROTOCOL,
  normalizeHistoricalSnapshotAcquisitions,
  normalizeHistoricalSnapshotRepresentation,
  parseHistoricalSnapshotBoundary,
  type HistoricalSnapshotAcquisitionUnit,
  type HistoricalSnapshotBoundaryContract,
} from "./historical-snapshot-boundary.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

function boundary(task: string): HistoricalSnapshotBoundaryContract {
  const contract = parseHistoricalSnapshotBoundary(task);
  if (contract === undefined) throw new Error(`expected boundary contract for: ${task}`);
  return contract;
}

function unit(input: Partial<HistoricalSnapshotAcquisitionUnit> & {
  memberKey: string;
  timestamp: string;
}): HistoricalSnapshotAcquisitionUnit {
  return {
    artifactDigest: DIGEST_A,
    artifactPath: `/artifacts/${input.memberKey}.json`,
    representation: "direct",
    ...input,
  };
}

describe("historical snapshot boundary wording", () => {
  it.each([
    [
      "Use the latest version as of February 2024.",
      "version",
      "month",
      "2024-02",
      "2024-02-29T23:59:59.999Z",
    ],
    [
      "Return the last revision for each requested member as of 2023.",
      "revision",
      "year",
      "2023",
      "2023-12-31T23:59:59.999Z",
    ],
    [
      "Find the latest record as of 2024-04-12.",
      "record",
      "date",
      "2024-04-12",
      "2024-04-12T23:59:59.999Z",
    ],
    [
      "Compare the latest snapshots for the requested members as of the end of 12 Apr 2024.",
      "snapshot",
      "date",
      "2024-04-12",
      "2024-04-12T23:59:59.999Z",
    ],
  ] as const)("parses %s into a closed UTC period", (task, artifactKind, granularity, closedPeriod, end) => {
    expect(parseHistoricalSnapshotBoundary(task)).toEqual({
      protocol: HISTORICAL_SNAPSHOT_BOUNDARY_PROTOCOL,
      selection: "latest-at-or-before",
      artifactKind,
      boundary: { granularity, closedPeriod, inclusiveEndUtc: end },
    });
  });

  it("uses the actual calendar end for non-leap months", () => {
    expect(boundary("Use the latest version as of February 2023.").boundary.inclusiveEndUtc)
      .toBe("2023-02-28T23:59:59.999Z");
    expect(boundary("Use the latest version as of 2024-06.").boundary.inclusiveEndUtc)
      .toBe("2024-06-30T23:59:59.999Z");
  });

  it.each([
    ["Use the last June 2023 versions for the requested members.", "version", "2023-06-30T23:59:59.999Z"],
    ["Use the last versions in June 2023.", "version", "2023-06-30T23:59:59.999Z"],
    ["Use the latest revision for each requested member in April 2022.", "revision", "2022-04-30T23:59:59.999Z"],
    ["Return the last 2021 snapshots.", "snapshot", "2021-12-31T23:59:59.999Z"],
    ["Return the latest 7 May 2020 record.", "record", "2020-05-07T23:59:59.999Z"],
  ] as const)("supports equivalent closed-period ordering: %s", (task, artifactKind, inclusiveEndUtc) => {
    expect(parseHistoricalSnapshotBoundary(task)).toMatchObject({
      selection: "latest-at-or-before",
      artifactKind,
      boundary: { inclusiveEndUtc },
    });
  });

  it.each([
    "Summarize the latest report as of March 2024.",
    "Summarize the snapshot as of March 2024.",
    "Use the latest version from March 2024.",
    "Use the latest version as of the present.",
    "Use the latest version as of Q2 2024.",
    "Use the latest version as of 03/04/2024.",
    "Use the latest version as of 2024-02-30.",
    "Use the latest version as of 2024 through 2025.",
    "Use the latest version as of 2024/2025.",
    "Use the latest version as of 2024 and 2025.",
    "Use the latest version as of 2024-02-29, 12:00 UTC.",
    "Use the latest version as of February 29, 2024, 12:00 UTC.",
    "Use the latest version as of 2024-02-29T12:00:00Z.",
    "Use the last versions in 2024 through 2025.",
    "Use the last 2024 to 2025 snapshots.",
    "Use the latest version, but summarize all records as of 2024.",
    "Use the latest versions, but compare revisions in 2024.",
    "Use the latest version and the latest record as of June 2024.",
  ])("does not activate for false-positive or non-closed wording: %s", (task) => {
    expect(parseHistoricalSnapshotBoundary(task)).toBeUndefined();
  });

  it("rejects contradictory boundary mentions instead of choosing one", () => {
    expect(parseHistoricalSnapshotBoundary(
      "Use the latest record as of March 2024, then the latest record as of April 2024.",
    )).toBeUndefined();
  });
});

describe("historical snapshot host normalization", () => {
  const contract = boundary("Use the latest snapshot for every requested member as of March 2024.");

  it("includes before/on-boundary units, excludes after-boundary units, and chooses the greatest timestamp", () => {
    const result = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [
        unit({ memberKey: "member-alpha", timestamp: "2024-02-10T08:00:00Z", artifactDigest: DIGEST_A }),
        unit({
          memberKey: "member-alpha",
          timestamp: "2024-03-31T23:59:59.999Z",
          artifactDigest: DIGEST_B,
          artifactPath: "/artifacts/member-alpha-boundary.json",
        }),
        unit({
          memberKey: "member-alpha",
          timestamp: "2024-04-01T00:00:00.000Z",
          artifactDigest: DIGEST_C,
          artifactPath: "/artifacts/member-alpha-after.json",
        }),
      ],
    });

    expect(result.accepted).toBe(true);
    if (!result.accepted) return;
    expect(result.manifest.memberToArtifact).toEqual([
      expect.objectContaining({
        memberKey: "member-alpha",
        timestampUtc: "2024-03-31T23:59:59.999Z",
        artifactDigest: DIGEST_B,
      }),
    ]);
    expect(result.diagnostics.excludedAfterBoundaryCount).toBe(1);
  });

  it("accepts the latest earlier artifact when no artifact exists on the boundary", () => {
    const result = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [
        unit({ memberKey: "member-alpha", timestamp: "2024-01-02", artifactDigest: DIGEST_A }),
        unit({ memberKey: "member-alpha", timestamp: "2024-03-20T11:00:00+02:00", artifactDigest: DIGEST_B }),
      ],
    });

    expect(result.accepted).toBe(true);
    if (!result.accepted) return;
    expect(result.manifest.memberToArtifact[0]).toMatchObject({
      timestampUtc: "2024-03-20T09:00:00.000Z",
      artifactDigest: DIGEST_B,
    });
  });

  it("dedupes exact identities after representation normalization without changing the manifest SHA", () => {
    const observation = unit({
      memberKey: "member-alpha",
      timestamp: "2024-03-20T09:00:00Z",
      representation: "Direct Source Representation",
    });
    const single = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [observation],
    });
    const duplicated = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [
        { ...observation, representation: "source_direct" },
        observation,
      ],
    });

    expect(single.accepted).toBe(true);
    expect(duplicated.accepted).toBe(true);
    if (!single.accepted || !duplicated.accepted) return;
    expect(duplicated.diagnostics.deduplicatedIdentityCount).toBe(1);
    expect(duplicated.manifest.sha256).toBe(single.manifest.sha256);
    expect(duplicated.manifest.memberToArtifact).toHaveLength(1);
  });

  it("unifies byte-distinct direct and wrapped artifacts with one host payload identity", () => {
    const payloadIdentityDigest = "d".repeat(64);
    const direct = unit({
      memberKey: "member-alpha",
      timestamp: "2024-03-20T09:00:00Z",
      artifactDigest: DIGEST_A,
      artifactPath: "/artifacts/direct.json",
      representation: "direct",
      payloadIdentityDigest,
    });
    const wrapped = unit({
      memberKey: "member-alpha",
      timestamp: "2024-03-20T09:00:00Z",
      artifactDigest: DIGEST_B,
      artifactPath: "/artifacts/wrapped.json",
      representation: "wrapped",
      payloadIdentityDigest,
    });
    const directFirst = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [direct, wrapped],
    });
    const wrappedFirst = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [wrapped, direct],
    });

    expect(directFirst.accepted).toBe(true);
    expect(wrappedFirst.accepted).toBe(true);
    if (!directFirst.accepted || !wrappedFirst.accepted) return;
    expect(directFirst.diagnostics.deduplicatedIdentityCount).toBe(1);
    expect(directFirst.manifest.sha256).toBe(wrappedFirst.manifest.sha256);
    expect(directFirst.manifest.memberToArtifact).toEqual([expect.objectContaining({
      artifactDigest: DIGEST_A,
      artifactPath: "/artifacts/direct.json",
      representation: "direct",
      payloadIdentityDigest,
    })]);
  });

  it("keeps same-timestamp payloads ambiguous when canonical payload identities differ", () => {
    const result = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [
        unit({
          memberKey: "member-alpha",
          timestamp: "2024-03-20T09:00:00Z",
          artifactDigest: DIGEST_A,
          payloadIdentityDigest: "d".repeat(64),
        }),
        unit({
          memberKey: "member-alpha",
          timestamp: "2024-03-20T09:00:00Z",
          artifactDigest: DIGEST_B,
          artifactPath: "/artifacts/member-alpha-conflict.json",
          representation: "wrapped",
          payloadIdentityDigest: "e".repeat(64),
        }),
      ],
    });

    expect(result.accepted).toBe(false);
    if (result.accepted) return;
    expect(result.reasons).toContainEqual({
      code: "ambiguous-latest-artifact",
      memberKey: "member-alpha",
    });
  });

  it("rejects conflicting artifacts at the same latest timestamp", () => {
    const result = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha"],
      units: [
        unit({ memberKey: "member-alpha", timestamp: "2024-03-20T09:00:00Z", artifactDigest: DIGEST_A }),
        unit({
          memberKey: "member-alpha",
          timestamp: "2024-03-20T09:00:00Z",
          artifactDigest: DIGEST_B,
          artifactPath: "/artifacts/member-alpha-conflict.json",
        }),
      ],
    });

    expect(result.accepted).toBe(false);
    if (result.accepted) return;
    expect(result.reasons).toContainEqual({
      code: "ambiguous-latest-artifact",
      memberKey: "member-alpha",
    });
    expect(result.coveredMemberKeys).toEqual([]);
  });

  it("normalizes direct and wrapped labels in the member-to-artifact manifest", () => {
    expect(normalizeHistoricalSnapshotRepresentation("source_direct")).toBe("direct");
    expect(normalizeHistoricalSnapshotRepresentation("Wrapper Payload")).toBe("wrapped");
    expect(normalizeHistoricalSnapshotRepresentation("not direct")).toBeUndefined();

    const result = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha", "member-beta"],
      units: [
        unit({ memberKey: "member-alpha", timestamp: "2024-03-01", representation: "source-direct" }),
        unit({
          memberKey: "member-beta",
          timestamp: "2024-03-02",
          artifactDigest: DIGEST_B,
          representation: "wrapped source representation",
        }),
      ],
    });

    expect(result.accepted).toBe(true);
    if (!result.accepted) return;
    expect(result.manifest.memberToArtifact.map((entry) => entry.representation)).toEqual(["direct", "wrapped"]);
  });

  it("fails closed when any runtime-requested member has no eligible artifact", () => {
    const result = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-alpha", "member-beta"],
      units: [
        unit({ memberKey: "member-alpha", timestamp: "2024-03-01" }),
        unit({ memberKey: "member-beta", timestamp: "2024-04-01" }),
      ],
    });

    expect(result.accepted).toBe(false);
    if (result.accepted) return;
    expect(result.coveredMemberKeys).toEqual(["member-alpha"]);
    expect(result.reasons).toContainEqual({ code: "missing-member", memberKey: "member-beta" });
    expect(result.diagnostics.excludedAfterBoundaryCount).toBe(1);
  });

  it.each([
    null,
    { contract, requestedMemberKeys: null, units: [] },
    { contract, requestedMemberKeys: ["member-alpha"], units: null },
    { contract, requestedMemberKeys: ["member-alpha"], units: [null] },
  ])("rejects malformed runtime-shaped input without throwing", (malformed) => {
    const result = normalizeHistoricalSnapshotAcquisitions(
      malformed as unknown as Parameters<typeof normalizeHistoricalSnapshotAcquisitions>[0],
    );
    expect(result.accepted).toBe(false);
    if (result.accepted) return;
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it("emits a versioned complete manifest with stable SHA independent of acquisition order", () => {
    const units = [
      unit({ memberKey: "member-alpha", timestamp: "2024-03-04", artifactDigest: DIGEST_A }),
      unit({
        memberKey: "member-beta",
        timestamp: "2024-03-05",
        artifactDigest: `sha256:${DIGEST_B.toUpperCase()}`,
        representation: "source wrapper",
      }),
      unit({ memberKey: "unrequested-member", timestamp: "2024-03-06", artifactDigest: DIGEST_C }),
    ];
    const forward = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-beta", "member-alpha"],
      units,
    });
    const reversed = normalizeHistoricalSnapshotAcquisitions({
      contract,
      requestedMemberKeys: ["member-beta", "member-alpha"],
      units: [...units].reverse(),
    });

    expect(forward.accepted).toBe(true);
    expect(reversed.accepted).toBe(true);
    if (!forward.accepted || !reversed.accepted) return;
    expect(forward.manifest).toEqual(reversed.manifest);
    expect(forward.manifest).toMatchObject({
      protocol: HISTORICAL_SNAPSHOT_MANIFEST_PROTOCOL,
      requested: { memberCount: 2, memberKeys: ["member-beta", "member-alpha"] },
      covered: { memberCount: 2, memberKeys: ["member-beta", "member-alpha"] },
    });
    expect(forward.manifest.memberToArtifact.map((entry) => entry.memberKey))
      .toEqual(["member-beta", "member-alpha"]);
    expect(forward.manifest.memberToArtifact[0]?.artifactDigest).toBe(DIGEST_B);
    expect(forward.manifest.sha256).toMatch(/^[a-f0-9]{64}$/u);
  });
});
