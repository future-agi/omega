// One refusal wording everywhere: a 403 the caller meets on the attempt (a rerun, an edit of a message, an edited fork, Run several,
// a schedule change) reads "Your role can't <action>", in the words caller-may.ts gives the control the list turns off; it is not
// the server's raw line and not prefixed with "Something went wrong:".
import { StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { CALLER_REFUSED_REASON } from "./caller-may.js";
import { forgetRefusals } from "./refusals-seen.js";
import { rerunRefusal } from "../chat/bridge-rerun.js";
import { editRefusal } from "../chat/bridge-edit.js";
import { stateEditRefusal } from "../fork/state-edit-fork.js";
import { batchRefusal } from "../runs/RunManySheet.js";
import { scheduleRefusal } from "../schedules/SchedulesPanel.js";

const viewer: StudioCaller = { name: "Robin Reader", kind: "user", may: [] };
const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller: viewer
};
const refused = () => new StudioClientError(403, "forbidden", "Viewers can read conversations and runs but cannot start, change or delete them");
afterEach(() => forgetRefusals());

describe("a 403 met on the attempt reads in the one role form", () => {
  it("says Your role can't for a rerun, a message edit, an edited fork, Run several and a schedule change", () => {
    expect(rerunRefusal(refused(), info).text).toBe(CALLER_REFUSED_REASON.run);
    expect(editRefusal(refused(), info)).toBe(CALLER_REFUSED_REASON.run);
    expect(stateEditRefusal(refused(), info)).toBe(CALLER_REFUSED_REASON.run);
    expect(batchRefusal(refused(), info)).toBe(CALLER_REFUSED_REASON["runs:create"]);
    expect(scheduleRefusal(refused(), info, "create").text).toBe(CALLER_REFUSED_REASON["crons:create"]);
    expect(scheduleRefusal(refused(), info, "change").text).toBe("Your role can't change schedules");
  });
});
