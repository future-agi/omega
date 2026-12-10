import { types as utilTypes } from "node:util";
import { BrowserWorkspaceBindingError } from "./browser-error-codes.js";

/** Trusted embedder identity. Never supplied by a browser tool or deserialized as authority. */
export interface BrowserWorkspaceBinding {
  readonly workspaceId: string;
  readonly profileId?: string;
}

/** Snapshot own data fields only; mutation of the caller's object cannot change the held scope. */
export function freezeWorkspaceBinding(value: unknown): BrowserWorkspaceBinding | undefined {
  if (value === undefined) return undefined;
  try {
    if (value === null || typeof value !== "object" || utilTypes.isProxy(value) || Array.isArray(value)) throw new BrowserWorkspaceBindingError();
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new BrowserWorkspaceBindingError();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Object.keys(descriptors).some(key => key !== "workspaceId" && key !== "profileId")) throw new BrowserWorkspaceBindingError();
    const workspace = Object.hasOwn(descriptors, "workspaceId") ? descriptors.workspaceId : undefined;
    const profile = Object.hasOwn(descriptors, "profileId") ? descriptors.profileId : undefined;
    const valid = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 1024 && id.trim() === id;
    if (!workspace || !Object.hasOwn(workspace, "value") || !valid(workspace.value)) throw new BrowserWorkspaceBindingError();
    if (profile && (!Object.hasOwn(profile, "value") || !valid(profile.value))) throw new BrowserWorkspaceBindingError();
    return Object.freeze({ workspaceId: workspace.value as string, ...(profile ? { profileId: profile.value as string } : {}) });
  } catch {
    throw new BrowserWorkspaceBindingError();
  }
}
