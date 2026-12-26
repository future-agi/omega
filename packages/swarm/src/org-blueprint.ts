/**
 * Declarative Agent Organization Blueprints (`OrgBlueprint`) and Built-in Templates.
 *
 * Defines repeatable Departments -> Squads -> Roles -> Model Tier -> Compute Placement ->
 * Budget Share -> Memory Scope -> MCP Tools specifications, validated fail-closed before launch.
 */

import { MICRO_USD_PER_USD, type OrgBlueprint } from "./types.js";

/** Validation result for an `OrgBlueprint`. */
export interface OrgBlueprintValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly totalPlannedWorkers: number;
  readonly totalSquads: number;
  readonly totalDepartments: number;
}

/** Validate basis-point shares, role counts, and verifier presence on an `OrgBlueprint`. */
export function validateOrgBlueprint(blueprint: OrgBlueprint): OrgBlueprintValidation {
  const errors: string[] = [];
  if (blueprint.blueprintId.trim().length === 0) {
    errors.push("blueprintId must be non-empty");
  }
  if (blueprint.branchingFactor < 2 || blueprint.branchingFactor > 64) {
    errors.push("branchingFactor must be between 2 and 64");
  }
  if (blueprint.defaultBudgetMicroUsd < 0n) {
    errors.push("defaultBudgetMicroUsd must be non-negative");
  }
  if (blueprint.departments.length === 0) {
    errors.push("blueprint must declare at least one department");
  }

  let deptShareSum = 0;
  let totalSquads = 0;
  let totalWorkers = 0;
  for (const dept of blueprint.departments) {
    deptShareSum += dept.budgetShareBps;
    if (dept.squads.length === 0) {
      errors.push(`department ${dept.departmentId} has no squads`);
    }
    let squadShareSum = 0;
    for (const squad of dept.squads) {
      totalSquads += 1;
      squadShareSum += squad.budgetShareBps;
      if (squad.roles.length === 0) {
        errors.push(`squad ${squad.squadId} has no roles`);
      }
      let roleShareSum = 0;
      for (const role of squad.roles) {
        roleShareSum += role.budgetShareBps;
        if (role.count < 1) {
          errors.push(`role ${role.role} in squad ${squad.squadId} must have count >= 1`);
        }
        totalWorkers += role.count;
      }
      if (roleShareSum > 10_000) {
        errors.push(`squad ${squad.squadId} role budget shares exceed 10000 bps (${roleShareSum})`);
      }
    }
    if (squadShareSum > 10_000) {
      errors.push(
        `department ${dept.departmentId} squad budget shares exceed 10000 bps (${squadShareSum})`,
      );
    }
  }
  if (deptShareSum > 10_000) {
    errors.push(`department budget shares exceed 10000 bps (${deptShareSum})`);
  }

  return {
    valid: errors.length === 0,
    errors,
    totalPlannedWorkers: totalWorkers,
    totalSquads,
    totalDepartments: blueprint.departments.length,
  };
}

/** Four built-in production-ready organization blueprints. */
export const BUILTIN_ORG_BLUEPRINTS: readonly OrgBlueprint[] = [
  {
    blueprintId: "engineering-swarm",
    label: "Engineering Swarm",
    description:
      "Full-stack feature delivery org with Architecture, Implementation, and Blind Verification squads.",
    defaultBudgetMicroUsd: 25n * MICRO_USD_PER_USD,
    branchingFactor: 12,
    memoryNamespace: "org:engineering",
    departments: [
      {
        departmentId: "eng-core",
        label: "Core Engineering",
        budgetShareBps: 7000,
        squads: [
          {
            squadId: "backend-squad",
            label: "Backend & Runtime Squad",
            leadModelTier: "frontier",
            budgetShareBps: 5000,
            roles: [
              {
                role: "backend-implementer",
                count: 4,
                modelTier: "balanced",
                budgetShareBps: 7500,
                placement: {
                  arch: "arm64",
                  sharing: "shared-pool",
                  worktree: "isolated-branch",
                  preferredProviders: ["docker-gvisor", "local-worktree"],
                },
                mcpTools: ["swarm_drive_read", "swarm_drive_write", "swarm_lease_acquire"],
                memoryScope: "repo:backend",
              },
              {
                role: "backend-verifier",
                count: 1,
                modelTier: "cross-model-verifier",
                budgetShareBps: 2500,
                isVerifier: true,
                placement: {
                  arch: "arm64",
                  sharing: "shared-with-parent",
                  worktree: "shared-readonly",
                },
                mcpTools: ["swarm_verify", "swarm_proof_pack"],
                memoryScope: "repo:backend",
              },
            ],
          },
          {
            squadId: "frontend-squad",
            label: "Frontend & UI Squad",
            leadModelTier: "balanced",
            budgetShareBps: 5000,
            roles: [
              {
                role: "ui-implementer",
                count: 3,
                modelTier: "balanced",
                budgetShareBps: 7500,
                placement: {
                  arch: "arm64",
                  sharing: "shared-pool",
                  worktree: "isolated-branch",
                },
                mcpTools: ["swarm_drive_read", "swarm_lease_acquire"],
                memoryScope: "repo:frontend",
              },
              {
                role: "ui-verifier",
                count: 1,
                modelTier: "cross-model-verifier",
                budgetShareBps: 2500,
                isVerifier: true,
                placement: { sharing: "shared-with-parent", worktree: "shared-readonly" },
                mcpTools: ["swarm_verify", "swarm_proof_pack"],
                memoryScope: "repo:frontend",
              },
            ],
          },
        ],
      },
      {
        departmentId: "release-qa",
        label: "Blind Verification & Release",
        budgetShareBps: 3000,
        squads: [
          {
            squadId: "release-gate-squad",
            label: "Release Gate Squad",
            leadModelTier: "cross-model-verifier",
            budgetShareBps: 10_000,
            roles: [
              {
                role: "blind-auditor",
                count: 2,
                modelTier: "cross-model-verifier",
                budgetShareBps: 10_000,
                isVerifier: true,
                placement: {
                  sharing: "dedicated",
                  worktree: "shared-readonly",
                  preferredProviders: ["docker-gvisor", "e2b"],
                },
                mcpTools: ["swarm_verify", "swarm_proof_pack", "swarm_pr_review"],
                memoryScope: "org:engineering",
              },
            ],
          },
        ],
      },
    ],
  },
  {
    blueprintId: "security-audit-swarm",
    label: "Security Audit Swarm",
    description:
      "Isolated threat-modeling, static/dynamic exploit auditing, and blind remediation verification org.",
    defaultBudgetMicroUsd: 20n * MICRO_USD_PER_USD,
    branchingFactor: 8,
    memoryNamespace: "org:security",
    departments: [
      {
        departmentId: "appsec-discovery",
        label: "Discovery & Threat Modeling",
        budgetShareBps: 5000,
        squads: [
          {
            squadId: "auth-boundary-squad",
            label: "Auth & Tenancy Boundary Squad",
            leadModelTier: "frontier",
            budgetShareBps: 10_000,
            roles: [
              {
                role: "boundary-auditor",
                count: 3,
                modelTier: "frontier",
                budgetShareBps: 10_000,
                placement: {
                  sharing: "dedicated",
                  worktree: "shared-readonly",
                  preferredProviders: ["docker-gvisor", "e2b"],
                },
                mcpTools: ["swarm_drive_read", "swarm_board_post"],
                memoryScope: "org:security",
              },
            ],
          },
        ],
      },
      {
        departmentId: "remediation-verify",
        label: "Patch & Blind Verification",
        budgetShareBps: 5000,
        squads: [
          {
            squadId: "hardening-squad",
            label: "Hardening Squad",
            leadModelTier: "frontier",
            budgetShareBps: 10_000,
            roles: [
              {
                role: "security-patcher",
                count: 2,
                modelTier: "frontier",
                budgetShareBps: 6000,
                placement: { sharing: "dedicated", worktree: "isolated-branch" },
                mcpTools: ["swarm_lease_acquire", "swarm_drive_write"],
                memoryScope: "org:security",
              },
              {
                role: "independent-verifier",
                count: 2,
                modelTier: "cross-model-verifier",
                budgetShareBps: 4000,
                isVerifier: true,
                placement: { sharing: "dedicated", worktree: "shared-readonly" },
                mcpTools: ["swarm_verify", "swarm_proof_pack"],
                memoryScope: "org:security",
              },
            ],
          },
        ],
      },
    ],
  },
  {
    blueprintId: "pr-autofix-fleet",
    label: "PR Autofix Fleet",
    description:
      "High-throughput CI triage, review-comment autofix, merge-conflict resolution, and blind PR verification.",
    defaultBudgetMicroUsd: 15n * MICRO_USD_PER_USD,
    branchingFactor: 16,
    memoryNamespace: "org:pr-autofix",
    departments: [
      {
        departmentId: "ci-autofix-dept",
        label: "CI & Review Autofix",
        budgetShareBps: 10_000,
        squads: [
          {
            squadId: "ci-triage-squad",
            label: "CI Triage & Fix Squad",
            leadModelTier: "balanced",
            budgetShareBps: 6500,
            roles: [
              {
                role: "ci-fixer",
                count: 6,
                modelTier: "auto-cheap",
                budgetShareBps: 8000,
                placement: {
                  arch: "arm64",
                  sharing: "shared-pool",
                  worktree: "isolated-branch",
                  preferredProviders: ["shared-host", "daytona", "e2b"],
                },
                mcpTools: ["swarm_pr_autofix", "swarm_lease_acquire", "swarm_board_post"],
                memoryScope: "org:pr-autofix",
              },
              {
                role: "ci-verifier",
                count: 2,
                modelTier: "cross-model-verifier",
                budgetShareBps: 2000,
                isVerifier: true,
                placement: { sharing: "shared-with-parent", worktree: "shared-readonly" },
                mcpTools: ["swarm_verify", "swarm_proof_pack"],
                memoryScope: "org:pr-autofix",
              },
            ],
          },
          {
            squadId: "review-squad",
            label: "AGENTS.md PR Review Squad",
            leadModelTier: "frontier",
            budgetShareBps: 3500,
            roles: [
              {
                role: "pr-reviewer",
                count: 3,
                modelTier: "cross-model-verifier",
                budgetShareBps: 10_000,
                isVerifier: true,
                placement: { sharing: "shared-pool", worktree: "shared-readonly" },
                mcpTools: ["swarm_pr_review", "swarm_proof_pack"],
                memoryScope: "org:pr-autofix",
              },
            ],
          },
        ],
      },
    ],
  },
  {
    blueprintId: "hyperscale-map-reduce",
    label: "Hyperscale Map-Reduce",
    description:
      "Fractal map-reduce tree designed for 1,000 to 1,000,000 elastic shards with O(1) lead rollups.",
    defaultBudgetMicroUsd: 100n * MICRO_USD_PER_USD,
    branchingFactor: 16,
    memoryNamespace: "org:hyperscale",
    departments: [
      {
        departmentId: "map-fleet",
        label: "Map Execution Fleet",
        budgetShareBps: 8000,
        squads: [
          {
            squadId: "shard-mappers",
            label: "Elastic Shard Mappers",
            leadModelTier: "auto-cheap",
            budgetShareBps: 10_000,
            roles: [
              {
                role: "shard-worker",
                count: 16,
                modelTier: "auto-cheap",
                budgetShareBps: 10_000,
                placement: {
                  arch: "arm64",
                  sharing: "shared-pool",
                  worktree: "shared-readonly",
                  preferredProviders: ["shared-host", "modal", "kubernetes", "docker-gvisor"],
                },
                mcpTools: ["swarm_drive_read", "swarm_board_post"],
                memoryScope: "org:hyperscale",
              },
            ],
          },
        ],
      },
      {
        departmentId: "reduce-verify",
        label: "Reduce & Proof Aggregation",
        budgetShareBps: 2000,
        squads: [
          {
            squadId: "reducers",
            label: "Verified Reducers",
            leadModelTier: "frontier",
            budgetShareBps: 10_000,
            roles: [
              {
                role: "proof-reducer",
                count: 4,
                modelTier: "cross-model-verifier",
                budgetShareBps: 10_000,
                isVerifier: true,
                placement: { sharing: "shared-with-parent", worktree: "shared-readonly" },
                mcpTools: ["swarm_verify", "swarm_proof_pack"],
                memoryScope: "org:hyperscale",
              },
            ],
          },
        ],
      },
    ],
  },
];

/** Registry managing built-in and user-defined declarative `OrgBlueprint`s. */
export class OrgBlueprintRegistry {
  private readonly blueprints = new Map<string, OrgBlueprint>();

  constructor(includeBuiltins = true) {
    if (includeBuiltins) {
      for (const blueprint of BUILTIN_ORG_BLUEPRINTS) {
        this.blueprints.set(blueprint.blueprintId, blueprint);
      }
    }
  }

  /** Register or update a validated `OrgBlueprint`. */
  register(blueprint: OrgBlueprint): OrgBlueprintValidation {
    const validation = validateOrgBlueprint(blueprint);
    if (!validation.valid) {
      throw new Error(
        `Invalid OrgBlueprint (${blueprint.blueprintId}): ${validation.errors.join("; ")}`,
      );
    }
    this.blueprints.set(blueprint.blueprintId, blueprint);
    return validation;
  }

  /** Retrieve an `OrgBlueprint` by ID. */
  get(blueprintId: string): OrgBlueprint | undefined {
    return this.blueprints.get(blueprintId);
  }

  /** List all registered `OrgBlueprint`s sorted by ID. */
  list(): readonly OrgBlueprint[] {
    return [...this.blueprints.values()].sort((a, b) => a.blueprintId.localeCompare(b.blueprintId));
  }
}
