// Surface organ posture — RE-EXPORT. The definitions moved to `@omega/core`
// (`core/src/surface-organ-posture.ts`); this path is kept because it is what every migrated surface
// already imports, and moving a contract must not move its call sites.
//
// WHY IT MOVED: the posture is a fact the MANAGED executor has to state, and managed is built inside
// `@omega/core`. `@omega/agent-harness` depends on core and never the reverse, so a posture type
// defined here was one managed could never name. See the header of
// `core/src/surface-parity-attestation.ts` for the full argument: the contract sits low, the
// convenience assembler stays high.

export {
  OMEGA_SURFACE_ORGAN_POSTURE_ENV,
  OMEGA_SURFACE_ORGAN_POSTURE_FLAG,
  isSurfaceOrganPosture,
  resolveSurfaceOrganPosture,
  surfaceOrganPostureFromWiring,
  surfaceOrganPostureIsFlagship
} from "@omega/core";

export type {
  ResolveSurfaceOrganPostureInput,
  SurfaceOrganPosture,
  SurfaceOrganPostureResolution,
  SurfaceOrganPostureSource
} from "@omega/core";
