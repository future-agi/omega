/**
 * The fail-closed default browser provider: no real browser driver is configured, so every
 * operation rejects with the typed `browser_unavailable` {@link AgentBrowserError}. Reads that
 * only inspect recorded state (`getSession`, `events`) answer `session_not_found` because no
 * session can ever have been opened.
 *
 * @module harness-os/agent-browser/unavailable-provider
 */

import { AgentBrowserError } from "./errors.js";
import { OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL } from "./constants.js";
import type { BrowserSessionProvider } from "./provider.js";

/** Default message: how to configure a real driver. */
export const BROWSER_UNAVAILABLE_MESSAGE =
  "No browser driver is configured. Pass HarnessOsOptions.agentBrowser (for example a PlaywrightBrowserSessionProvider from @omega/browser-tools-provider).";

/** Build a provider whose every driving method fails closed with `browser_unavailable`. */
export function createUnavailableBrowserSessionProvider(message: string = BROWSER_UNAVAILABLE_MESSAGE): BrowserSessionProvider {
  const refuse = async (): Promise<never> => {
    throw new AgentBrowserError("browser_unavailable", message);
  };
  return {
    protocol: OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL,
    openSession: refuse,
    navigate: refuse,
    act: refuse,
    screenshot: refuse,
    readDom: refuse,
    closeSession: refuse,
    getSession: async (sessionId: string) => {
      throw new AgentBrowserError("session_not_found", `No browser session ${sessionId}: ${message}`);
    },
    events: async () => []
  };
}
