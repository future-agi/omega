import { ownField } from "../../own-fields.js";
import { runOutsideDispatchAuthority } from "./dispatch-authority.js";
import { SessionWorkspaceError } from "./session-workspace.js";
import type { SandboxWorkspace } from "./types.js";

const descriptorOf = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const create = Object.create;
const freeze = Object.freeze;
const apply = Reflect.apply;

/** Read one own property once. Descriptor traps/getters run only outside every store. */
function captureField(value: object, key: string): unknown {
  const descriptor = descriptorOf(value, key);
  if (!descriptor) return undefined;
  if (hasOwn(descriptor, "value")) return ownField(descriptor, "value");
  const getter: unknown = ownField(descriptor, "get");
  return typeof getter === "function" ? apply(getter, value, []) : undefined;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new SessionWorkspaceError("workspace_unavailable", "Task workspace identity requires string data fields.");
  return value;
}

/**
 * Scope binding, not cached ownership authority. The provider still revalidates
 * its live ownership proof, machine and filesystem before every control.
 *
 * id/providerId/recoveryToken/createdAt identify the original ownership epoch;
 * rootDir binds its selected execution root; projectAttachment's kind/controlDir/
 * rootDevice/rootInode bind the separate control registry and selected inode.
 * They cannot be retargeted during a scope: adoption needs a new scope. label is
 * copied only as inert descriptive data. No other field (especially toJSON) is
 * read or retained. Nested attachment data is copied and frozen too.
 *
 * Own accessors are evaluated once at creation for handle compatibility. Their
 * values must be primitives; the resulting plain null-prototype frozen objects
 * contain only own data properties, no accessor, callback or serialization hook.
 */
export function snapshotTaskWorkspace(workspace: SandboxWorkspace): SandboxWorkspace {
  return runOutsideDispatchAuthority(() => {
    const snapshot = create(null) as unknown as Record<string, unknown>;
    for (const key of ["id", "providerId", "rootDir", "createdAt"] as const) snapshot[key] = text(captureField(workspace, key));
    for (const key of ["recoveryToken", "label"] as const) {
      const value = captureField(workspace, key);
      if (value !== undefined) snapshot[key] = text(value);
    }
    const source = captureField(workspace, "projectAttachment");
    if (source !== undefined) {
      if (source === null || typeof source !== "object" || captureField(source, "kind") !== "existing-project") {
        throw new SessionWorkspaceError("workspace_unavailable", "Task workspace attachment requires an owned project binding.");
      }
      const attachment = create(null) as unknown as Record<string, unknown>;
      attachment["kind"] = "existing-project";
      for (const key of ["controlDir", "rootDevice", "rootInode"] as const) attachment[key] = text(captureField(source, key));
      snapshot["projectAttachment"] = freeze(attachment);
    }
    return freeze(snapshot) as unknown as SandboxWorkspace;
  });
}
