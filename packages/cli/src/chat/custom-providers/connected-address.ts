import { connectedAddress } from "../../connect/model-registry-overlay.js";

const connected = new Map<string, Set<string>>();

/** Keeps the address a provider of a file was connected at. The file may name another one later; the chat goes on with this. */
export function noteConnectedAddress(id: string, baseUrl: string | undefined): void {
  if (baseUrl === undefined) return;
  const key = id.toLowerCase();
  connected.set(key, (connected.get(key) ?? new Set()).add(connectedAddress(baseUrl)));
}

/** Every address this process has connected the provider at: more than one when its file changed in between. */
export function connectedAddresses(id: string): readonly string[] {
  return [...(connected.get(id.toLowerCase()) ?? [])];
}
