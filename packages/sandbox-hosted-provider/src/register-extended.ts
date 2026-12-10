/**
 * @module register-extended
 *
 * Extended remote sandbox registration covering Omega Cloud (`omega`), Modal (`modal`),
 * E2B (`e2b`), and Daytona (`daytona`) without altering the existing `registerHostedSandboxProviders`
 * contract (`e2b` + `daytona`).
 */
import { registerRemoteSandboxProvider } from "@omega/core";
import { createModalSandbox, modalOptionsFromPolicy } from "./modal.js";
import { createOmegaHostedSandbox, omegaOptionsFromPolicy } from "./omega.js";
import { ownField } from "./own-fields.js";
import { registerHostedSandboxProviders, type HostedRegistrationOptions } from "./register.js";
import type { HostedSandboxOptions } from "./sandbox.js";

/** Options for {@link registerExtendedHostedSandboxProviders}. */
export interface ExtendedHostedRegistrationOptions extends HostedRegistrationOptions {
  readonly omegaApiUrl?: string;
  readonly modalApiUrl?: string;
}

/** Register the `omega` remote sandbox provider with `@omega/core`. */
export function registerOmegaHostedSandboxProvider(
  options: Pick<ExtendedHostedRegistrationOptions, "fetch" | "omegaApiUrl"> = {}
): () => void {
  const shared: HostedSandboxOptions = { label: "omega-remote-sandbox" };
  const fetchOpt = ownField(options, "fetch") === undefined ? {} : { fetch: ownField(options, "fetch")! };
  const apiUrlOpt = ownField(options, "omegaApiUrl") === undefined ? {} : { apiUrl: ownField(options, "omegaApiUrl")! };
  return registerRemoteSandboxProvider("omega", (policy) =>
    createOmegaHostedSandbox({
      ...shared,
      ...fetchOpt,
      ...apiUrlOpt,
      ...omegaOptionsFromPolicy(policy),
      ...(ownField(policy, "timeoutMs") === undefined ? {} : { defaultTimeoutMs: ownField(policy, "timeoutMs")! })
    })
  );
}

/** Register the `modal` remote sandbox provider with `@omega/core`. */
export function registerModalSandboxProvider(
  options: Pick<ExtendedHostedRegistrationOptions, "fetch" | "modalApiUrl"> = {}
): () => void {
  const shared: HostedSandboxOptions = { label: "omega-remote-sandbox" };
  const fetchOpt = ownField(options, "fetch") === undefined ? {} : { fetch: ownField(options, "fetch")! };
  const apiUrlOpt = ownField(options, "modalApiUrl") === undefined ? {} : { apiUrl: ownField(options, "modalApiUrl")! };
  return registerRemoteSandboxProvider("modal", (policy) =>
    createModalSandbox({
      ...shared,
      ...fetchOpt,
      ...apiUrlOpt,
      ...modalOptionsFromPolicy(policy),
      ...(ownField(policy, "timeoutMs") === undefined ? {} : { defaultTimeoutMs: ownField(policy, "timeoutMs")! })
    })
  );
}

/** Register all four hosted sandbox providers (`omega`, `modal`, `e2b`, `daytona`). */
export function registerExtendedHostedSandboxProviders(
  options: ExtendedHostedRegistrationOptions = {}
): () => void {
  const removeBase = registerHostedSandboxProviders(options);
  const removeOmega = registerOmegaHostedSandboxProvider(options);
  const removeModal = registerModalSandboxProvider(options);
  return () => {
    removeBase();
    removeOmega();
    removeModal();
  };
}
