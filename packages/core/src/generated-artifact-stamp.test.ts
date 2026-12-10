import { describe, expect, it } from "vitest";
import {
  currentGeneratedArtifactSchemaVersion,
  generatedArtifactSchemaStamp,
  isGeneratedArtifactStamped,
  stampGeneratedArtifact
} from "./generated-artifact-stamp.js";
import {
  OMEGA_SCHEMA_ARTIFACTS,
  OMEGA_SCHEMA_VERSION,
  planOmegaSchemaMigration
} from "./schema-versioning.js";

describe("generated artifact schema stamping", () => {
  it("stamps the version and kind the migration checker reads back", () => {
    const stamped = stampGeneratedArtifact({ id: "agent" }, "agent_spec");

    expect(stamped.metadata).toMatchObject({
      omegaSchemaVersion: OMEGA_SCHEMA_VERSION,
      omegaSchemaArtifactKind: "agent_spec"
    });
    expect(isGeneratedArtifactStamped(stamped, "agent_spec")).toBe(true);
  });

  it("preserves existing metadata and is idempotent", () => {
    const once = stampGeneratedArtifact({ id: "agent", metadata: { source: "omega init" } }, "agent_spec");
    const twice = stampGeneratedArtifact(once, "agent_spec");

    expect(twice.metadata).toEqual(once.metadata);
    expect(twice.metadata?.source).toBe("omega init");
  });

  it("reports an unstamped or stale artifact as not current", () => {
    expect(isGeneratedArtifactStamped({ id: "agent" }, "agent_spec")).toBe(false);
    expect(isGeneratedArtifactStamped({ metadata: { omegaSchemaVersion: "2020-01-01" } }, "agent_spec")).toBe(false);
  });

  it("rejects a stamp that declares a different artifact kind", () => {
    const stamped = stampGeneratedArtifact({ id: "wf" }, "workflow");

    expect(isGeneratedArtifactStamped(stamped, "agent_spec")).toBe(false);
    expect(isGeneratedArtifactStamped(stamped, "workflow")).toBe(true);
  });

  it("keeps every registered artifact kind stampable to a `current` migration plan", () => {
    for (const definition of OMEGA_SCHEMA_ARTIFACTS) {
      const stamped = stampGeneratedArtifact({ id: definition.kind }, definition.kind);
      const plan = planOmegaSchemaMigration({ artifactKind: definition.kind, document: stamped });

      expect(plan.status, definition.kind).toBe("current");
      expect(plan.comparison, definition.kind).toBe("same");
      expect(plan.requiredGates, definition.kind).toEqual([]);
    }
  });

  it("shares one current-version constant with the checker", () => {
    for (const definition of OMEGA_SCHEMA_ARTIFACTS) {
      expect(currentGeneratedArtifactSchemaVersion(definition.kind)).toBe(definition.currentVersion);
      expect(generatedArtifactSchemaStamp(definition.kind).omegaSchemaVersion).toBe(definition.currentVersion);
    }
    expect(currentGeneratedArtifactSchemaVersion()).toBe(OMEGA_SCHEMA_VERSION);
  });
});
