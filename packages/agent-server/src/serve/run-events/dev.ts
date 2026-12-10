// omega dev's run webhooks: one concern. omega dev's store queues a direct callback for each run that names an https
// webhook and sends it straight there, unsigned, with omega serve's own queue and sender. No configuration.
import { STUDIO_ANY_CALLBACK_ORIGIN, type StudioDevStore, type StudioRunEventsOptions } from "@omega/studio";
import { ServeRunEventsSender } from "./sender.js";

/** The run events options omega dev uses: direct delivery to any https origin. */
export const DEV_RUN_EVENTS: StudioRunEventsOptions = Object.freeze({
  environment: "development", revision: 1, directOrigins: Object.freeze([STUDIO_ANY_CALLBACK_ORIGIN])
});

/** Starts omega dev's run webhook sender on the dev store's notices and returns a handle that stops it. */
export function startDevRunEvents(devStore: StudioDevStore, options: { readonly log?: (line: string) => void } = {}): { stop(): Promise<void> } {
  const log = Object.hasOwn(options, "log") ? options.log : undefined;
  const sender = new ServeRunEventsSender({
    notices: devStore.notices,
    credential: { url: "", keyId: "", secret: "", directOrigins: [STUDIO_ANY_CALLBACK_ORIGIN] },
    log: log ?? ((line) => { process.stderr.write(`${line.replace(/^omega serve:/, "omega dev:")}\n`); })
  });
  sender.start();
  return { stop: () => sender.stop() };
}
