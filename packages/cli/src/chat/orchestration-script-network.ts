/**
 * What a first-time user reads about the network in an orchestration script, before approval and after a run.
 *
 * - Before approval: `orchestrationNetworkWarningLine` (orchestration-script-scan.ts) is one line of the approval
 *   card for a script that calls fetch, XMLHttpRequest, WebSocket or EventSource. It names the token and its card
 *   line and says the run will be refused. Approval is still possible; the realm refuses the call. A network module
 *   import or require is refused by the gate before any card, as before.
 * - At run time: {@link ORCHESTRATION_NETWORK_REFUSAL_SOURCE} builds the error of a run that failed with
 *   `network_disabled`. It names what was refused and, when the script text shows it, the host. Every host is
 *   refused (there is no allow-list), so the reason code is `network_disabled` for all of them.
 *
 * The realm gets no network globals: `typeof fetch` reads "undefined". The engine classifies the realm's own missing
 * global error (orchestration-script-engine.ts) and only then reads the host from the script text, outside the realm.
 * The host is a label in a failed run's message; it grants nothing and does not count as a result.
 */
import { ORCHESTRATION_NETWORK_DISABLED_MESSAGE } from "./orchestration-script-outcome.js";

export { ORCHESTRATION_NETWORK_DISABLED_MESSAGE };

/** The policy sentence of {@link ORCHESTRATION_NETWORK_DISABLED_MESSAGE}, without its final period. */
export const ORCHESTRATION_NETWORK_POLICY_HEAD = "Network access is off in orchestration scripts (sandbox policy)";

/** The next step of {@link ORCHESTRATION_NETWORK_DISABLED_MESSAGE}. */
export const ORCHESTRATION_NETWORK_NEXT_STEP = ORCHESTRATION_NETWORK_DISABLED_MESSAGE.startsWith(`${ORCHESTRATION_NETWORK_POLICY_HEAD}. `)
  ? ORCHESTRATION_NETWORK_DISABLED_MESSAGE.slice(ORCHESTRATION_NETWORK_POLICY_HEAD.length + 2)
  : ORCHESTRATION_NETWORK_DISABLED_MESSAGE;

/**
 * Source of `(subject, script) => message`, run by the engine outside the realm on host-side strings. `subject` is a
 * fixed name the engine chose (`fetch`, `WebSocket`, `require`, `an import of http` and so on). For a browser-style
 * network global the host comes from the first `subject("<url>")` call in the script text, else from the only http,
 * https, ws or wss host the script text names; a host is kept only when it reads as a plain DNS name or a bracketed
 * IPv6 address. `require` and an import name no host.
 */
export const ORCHESTRATION_NETWORK_REFUSAL_SOURCE = `(function (subject, script) {
  "use strict";
  const HEAD = ${JSON.stringify(ORCHESTRATION_NETWORK_POLICY_HEAD)};
  const NEXT = ${JSON.stringify(ORCHESTRATION_NETWORK_NEXT_STEP)};
  const SCHEMES = ["http://", "https://", "ws://", "wss://"];
  const HOST_SUBJECTS = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "navigator"]);
  const hostOf = (text) => {
    const lower = String(text).toLowerCase();
    const scheme = SCHEMES.find((prefix) => lower.startsWith(prefix));
    if (scheme === undefined) return undefined;
    let authority = lower.slice(scheme.length).split(/[\\/?#\\\\]/u)[0];
    authority = authority.slice(authority.lastIndexOf("@") + 1);
    const host = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.split(":")[0];
    if (host.length === 0 || host.length > 253) return undefined;
    return /^(?:[a-z0-9-]{1,63}\\.)*[a-z0-9-]{1,63}$|^\\[[0-9a-f:.]{2,45}\\]$/u.test(host) ? host : undefined;
  };
  const callHost = () => {
    let from = 0;
    for (let n = 0; n < 200; n += 1) {
      const at = script.indexOf(subject, from);
      if (at < 0) return undefined;
      from = at + subject.length;
      if (at > 0 && /[\\w$.]/u.test(script[at - 1])) continue;
      const call = /^\\s*\\(\\s*(["'\`])([^"'\`\\\\\\n]{1,2048})\\1/u.exec(script.slice(from, from + 2100));
      const host = call === null ? undefined : hostOf(call[2]);
      if (host !== undefined) return host;
    }
    return undefined;
  };
  const soleHost = () => {
    const hosts = new Set();
    for (const match of script.matchAll(/(?:https?|wss?):\\/\\/[^\\s"'\`\\\\<>]{1,2048}/giu)) {
      const host = hostOf(match[0]);
      if (host !== undefined) hosts.add(host);
      if (hosts.size > 1) return undefined;
    }
    return hosts.size === 1 ? Array.from(hosts)[0] : undefined;
  };
  let host;
  try { host = HOST_SUBJECTS.has(subject) && typeof script === "string" ? callHost() ?? soleHost() : undefined; } catch { host = undefined; }
  return HEAD + "; " + subject + (host !== undefined ? " to " + host : "") + " was refused. " + NEXT;
})`;
