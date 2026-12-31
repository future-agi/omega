// Why a cron that names a webhook is refused where no run events are sent, in the words of the server that refuses it: omega dev
// calls back only the runs started directly, and omega serve sends run events once it is set up for them. A run's own refusal is
// Studio's (threads/run-start.ts).

import type { ServeRunEventsState } from "./run-events/config.js";

const LEAVE_OUT = 'or send the cron again with "webhook": null.';
const SETTINGS =
  "OMEGA_RUN_CALLBACK_ORIGINS, OMEGA_RUN_CALLBACK_SECRET_FILE and OMEGA_DEPLOY_REVISION";

export function cronWebhookRefusal(why: ServeRunEventsState | "dev" | undefined): string {
  if (why === "dev")
    return `omega dev sends callbacks for runs started directly, not for the runs of a cron. Serve the project with omega serve and set ${SETTINGS}, ${LEAVE_OUT}`;
  if (why === "invalid_revision")
    return `This server sends no run events because OMEGA_DEPLOY_REVISION is missing or is not a whole number from 1. Set it and start the server again, ${LEAVE_OUT}`;
  if (why === "invalid_environment")
    return `This server sends no run events because OMEGA_DEPLOY_ENV is not a valid environment name. Correct it and start the server again, ${LEAVE_OUT}`;
  if (why === "check_run")
    return `This server only checks a deployment and sends no run events. Create the cron on the deployment, ${LEAVE_OUT}`;
  return `This server sends no run events, so its crons cannot call a webhook. Set ${SETTINGS} and start omega serve again, or deploy this agent on Future AGI, ${LEAVE_OUT}`;
}
