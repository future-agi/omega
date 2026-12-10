import { types as utilTypes } from "node:util";
import type { OmegaSkillArtifact } from "./skill-artifact.js";

/** A fail-closed diagnostic for input that cannot become inert, signed JSON data. */
export class SkillArtifactSnapshotError extends TypeError {
  readonly code = "SKILL_ARTIFACT_SNAPSHOT_INVALID" as const;
  constructor(readonly artifact: string, readonly path: string, reason: string) {
    super(`skill artifact snapshot rejected: ${artifact} at ${path}: ${reason}`);
    this.name = "SkillArtifactSnapshotError";
  }
}

/**
 * Capture the entire set before any signature, scan or grant calculation runs. Never read a caller
 * property by value: even provenance, diagnostic names and the outer array may contain behavior.
 * Copies contain only JSON data, no caller references; freeze children before their parent. Plain
 * records become null-prototype records so inherited fields cannot appear after capture either.
 */
export function snapshotSkillArtifacts(artifacts: readonly OmegaSkillArtifact[]): readonly OmegaSkillArtifact[] {
  return copyData(artifacts, "artifact set", "$", new Set(), true) as readonly OmegaSkillArtifact[];
}

function childPath(path: string, key: PropertyKey): string {
  return typeof key === "string" && /^[A-Za-z_$][\w$]*$/.test(key)
    ? `${path}.${key}` : `${path}[${JSON.stringify(String(key))}]`;
}

function copyData(value: unknown, artifact: string, path: string, ancestors: Set<object>, artifactSet = false): unknown {
  const fail = (reason: string): never => { throw new SkillArtifactSnapshotError(artifact, path, reason); };
  try {
    if (artifactSet && (value === null || typeof value !== "object")) return fail("expected an ordinary artifact array");
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "object") return fail("expected JSON-compatible data");
    // isProxy is inert, including for revoked proxies; check before reflection can invoke traps.
    if (utilTypes.isProxy(value)) return fail("proxies are not plain data");
    if (ancestors.has(value)) return fail("cyclic data is not JSON-compatible");
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      return fail("expected a plain object or ordinary array");
    }
    if (artifactSet && !array) return fail("expected an ordinary artifact array");
    const keys = Reflect.ownKeys(value);
    const length: number = array ? Object.getOwnPropertyDescriptor(value, "length")!.value : 0;
    if (array && keys.length !== length + 1) return fail("expected dense indexed array data without extra properties");
    const copy: object = array ? [] : Object.create(null);
    ancestors.add(value);
    for (const key of keys) {
      if (array && key === "length") continue;
      const propertyPath = childPath(path, key);
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!Object.hasOwn(descriptor, "value")) throw new SkillArtifactSnapshotError(artifact, propertyPath, "accessors are not plain data");
      if (typeof key !== "string" || !descriptor.enumerable) {
        throw new SkillArtifactSnapshotError(artifact, propertyPath, "expected enumerable string-keyed data");
      }
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length)) {
        throw new SkillArtifactSnapshotError(artifact, propertyPath, "expected an array index");
      }
      const id = artifactSet ? `artifacts[${key}]` : artifact;
      const location = artifactSet ? "$" : propertyPath;
      const data: unknown = descriptor.value;
      if (artifactSet && (data === null || typeof data !== "object" || (!utilTypes.isProxy(data) && Array.isArray(data)))) {
        throw new SkillArtifactSnapshotError(id, location, "expected an artifact object");
      }
      const captured = copyData(data, id, location, ancestors);
      // Define, rather than assign: a JSON '__proto__' key is data, never a prototype mutation.
      Object.defineProperty(copy, key, { value: captured, enumerable: true, writable: false, configurable: false });
    }
    ancestors.delete(value);
    return Object.freeze(copy);
  } catch (error) {
    if (error instanceof SkillArtifactSnapshotError) throw error;
    return fail("could not capture JSON data"); // Includes excessive nesting; never return a partial copy.
  }
}
