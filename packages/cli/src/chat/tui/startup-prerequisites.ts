import type { ManagedTuiClient } from "./managed-controller.js";

export interface TuiLaunchPrerequisites<Saved> {
  readonly managedClient: ManagedTuiClient | undefined;
  readonly connectConfig: Saved | undefined;
}

/** Start independent startup I/O together so a managed health check cannot delay local login loading. */
export async function loadTuiLaunchPrerequisites<Saved>(
  loadManagedClient: () => Promise<ManagedTuiClient | undefined>,
  loadConnectConfig: () => Promise<Saved | undefined>,
): Promise<TuiLaunchPrerequisites<Saved>> {
  const managedClientPromise = loadManagedClient();
  const connectConfigPromise = loadConnectConfig();
  const [managedClient, connectConfig] = await Promise.all([
    managedClientPromise,
    connectConfigPromise,
  ]);
  return { managedClient, connectConfig };
}
