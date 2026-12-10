// The provider defaults a model call's request applied, in one line that opens to each default and how to turn it off,
// and the reasoning summary the provider returned, closed until opened. Shared by the trace's and the step's call cards.
import type { ReactElement } from "react";
import type { StudioAppliedDefaults } from "@omega/studio-protocol/client";
import { SafeText } from "../render/SafeText.js";
import "./calls.css";

const DEFAULTS_DOCS = "https://github.com/future-agi/omega/blob/main/docs/public-docs/components/models-and-providers.md";
const EFFORT_DOCS = "https://github.com/future-agi/omega/blob/main/docs/public-docs/integrations/models/openai.md#reasoning-summaries";
const OPTED_OUT_WORDS: Readonly<Record<string, string>> = {
  serverTools: "server tools", promptCacheTtl: "cache lifetime", contextManagement: "context management",
  reasoningSummary: "reasoning summary", serviceTier: "service tier"
};
const toolWords = (names: readonly string[]): string => names.map((name) => name.replaceAll("_", " ")).join(", ");
const ttlWords = (ttl: string): string => ttl === "1h" ? "1 h" : ttl === "5m" ? "5 min" : ttl;

/** The effort with where it came from, as "high (run; overrides agent medium)"; the bare effort when the source is not recorded. */
function effortWords(applied: StudioAppliedDefaults): string {
  if (applied.effort === undefined) return "";
  if (applied.effortSource === undefined) return applied.effort;
  const overrides = applied.effortOverrides ?? [];
  const replaced = overrides.length > 0 ? `; overrides ${overrides.map((entry) => `${entry.source} ${entry.effort}`).join(", ")}` : "";
  return `${applied.effort} (${applied.effortSource}${replaced})`;
}

/** The one-line summary of the defaults a call applied, in sentence case, or the defaults turned off when none applied. */
export function providerDefaultsWords(applied: StudioAppliedDefaults): string {
  const parts = [
    ...(applied.contextManagement.length > 0 ? ["context management on"] : []),
    ...(applied.cacheTtl !== undefined ? [`cache ${ttlWords(applied.cacheTtl)}`] : []),
    ...(applied.serverTools.length > 0 ? [`server tools: ${toolWords(applied.serverTools)}`] : applied.serverToolsLeftOut !== undefined ? ["server tools left out"] : []),
    ...(applied.reasoningSummary !== undefined ? [`reasoning summary ${applied.reasoningSummary}`] : []),
    ...(applied.effort !== undefined ? [`effort ${effortWords(applied)}`] : []),
    ...(applied.serviceTier !== undefined ? [`${applied.serviceTier} tier`] : []),
    ...(applied.betas.length > 0 && applied.contextManagement.length === 0 ? [`beta headers: ${applied.betas.join(", ")}`] : [])
  ];
  const off = applied.optedOut.map((name) => OPTED_OUT_WORDS[name] ?? name);
  const line = parts.length > 0 ? parts.join(" · ") : off.length > 0 ? `turned off: ${off.join(", ")}` : "none";
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/**
 * The defaults row: the summary, opening to each default and how to turn it off. The way to turn one off is the text Core
 * recorded for how the provider was built (`optOut`), else the option of the same name. `open` shows it opened; without
 * it, the row opens by itself when a default bills. It also says why the provider's server tools are not on a request
 * (the agent lists no tools) and when the agent's own providerDefaults does not reach a provider the app registered.
 */
export function ProviderDefaults({ applied, open }: { readonly applied: StudioAppliedDefaults; readonly open?: boolean }): ReactElement {
  const optOut = applied.optOut ?? {};
  const off = (name: string, fallback: string): string => Object.hasOwn(optOut, name) && typeof optOut[name] === "string" ? optOut[name]! : fallback;
  // What a default costs, as Core recorded it from the docs' billed-defaults table; nothing when it recorded none.
  const costs: Readonly<Record<string, unknown>> = (applied as { readonly costs?: Readonly<Record<string, unknown>> }).costs ?? {};
  const cost = (name: string): string => Object.hasOwn(costs, name) && typeof costs[name] === "string" ? ` Costs: ${costs[name] as string}.` : "";
  const items: { readonly key: string; readonly what: string; readonly off: string | undefined; readonly cost?: string }[] = [
    ...(applied.contextManagement.length > 0 ? [{ key: "context", what: `Context management: ${applied.contextManagement.join(", ")}`, cost: cost("contextManagement"), off: off("contextManagement", "providerDefaults: { contextManagement: false }") }] : []),
    ...(applied.cacheTtl !== undefined ? [{ key: "ttl", what: `Cache lifetime ${ttlWords(applied.cacheTtl)}`, cost: cost("promptCacheTtl"), off: off("promptCacheTtl", "providerDefaults: { promptCacheTtl: false }") }] : []),
    ...(applied.serverTools.length > 0 ? [{ key: "server", what: `Server tools: ${applied.serverTools.join(", ")}`, cost: cost("serverTools"),
      off: off("serverTools", applied.provider === "anthropic" && applied.serverTools.some((name) => name === "web_search" || name === "web_fetch")
        ? "providerDefaults: { serverTools: false }, OMEGA_ANTHROPIC_SERVER_TOOLS=off, or deniedTools on the agent (web search and web fetch)" : "deniedTools on the agent") }] : []),
    ...(applied.reasoningSummary !== undefined ? [{ key: "summary", what: `Reasoning summary ${applied.reasoningSummary}`, cost: cost("reasoningSummary"), off: off("reasoningSummary", "providerDefaults: { reasoningSummary: false }") }] : []),
    ...(applied.effort !== undefined ? [{ key: "effort", what: `Reasoning effort ${effortWords(applied)}`, off: undefined }] : []),
    ...(applied.serviceTier !== undefined ? [{ key: "tier", what: `Service tier ${applied.serviceTier}`, cost: cost("serviceTier"), off: off("serviceTier", "providerDefaults: { serviceTier: false }") }] : []),
    // Why a default is not on this request, and an agent setting the provider does not take: said, so the row matches the trace.
    ...(applied.serverTools.length === 0 && applied.serverToolsLeftOut !== undefined
      ? [{ key: "server-left-out", what: `Server tools: none on this request: ${applied.serverToolsLeftOut}, so the provider leaves out its web search and web fetch`, off: undefined }] : []),
    ...(applied.agentOptOutIgnored !== undefined
      ? [{ key: "agent-opt-out", what: `The agent's ${applied.agentOptOutIgnored} does not apply to a provider the app registered; turn each default off on the provider, as its line says`, off: undefined }] : [])
  ];
  // Open by itself when a default the request applied bills.
  const bills = Object.values(costs).some((value) => typeof value === "string" && value !== "");
  return (
    <details className="provider-defaults" open={open ?? bills}>
      <summary>{providerDefaultsWords(applied)}</summary>
      <ul className="provider-defaults-list">
        {items.map((item) => <li key={item.key}>{item.what}.{item.cost}{item.off !== undefined && <> Turn off with <code>{item.off}</code>.</>}</li>)}
        {applied.provider === "openai" && applied.effort === undefined && (
          <li key="effort-hint" data-testid="provider-defaults-effort-hint">
            Set a reasoning effort on the run, the agent or the provider to get a summary. <a href={EFFORT_DOCS} target="_blank" rel="noreferrer">Reasoning summaries</a>
          </li>
        )}
        {applied.betas.length > 0 && <li key="betas">Beta headers: {applied.betas.join(", ")}.</li>}
        {applied.optedOut.length > 0 && <li key="off">Turned off for this provider: {applied.optedOut.map((name) => OPTED_OUT_WORDS[name] ?? name).join(", ")}.</li>}
      </ul>
      <a href={DEFAULTS_DOCS} target="_blank" rel="noreferrer">How provider defaults work</a>
    </details>
  );
}

/** The reasoning summary, closed by default. */
export function ReasoningSummary({ text, testId }: { readonly text: string; readonly testId: string }): ReactElement {
  return (
    <details className="reasoning-summary" data-testid={testId}>
      <summary>Reasoning summary</summary>
      <SafeText value={text} />
    </details>
  );
}
