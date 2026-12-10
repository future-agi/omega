// The client side of chat script approvals: one concern. Browser-safe (fetch only). Each body is checked before it is sent,
// and a refusal arrives as a StudioClientError whose `details.refusal` names the approval refusal code.

import {
  parseScriptApprovalDecideRequest, parseScriptApprovalRegisterRequest, parseScriptApprovalWaitRequest, parseScriptApprovalWithdrawRequest,
  type ScriptApprovalDecided, type ScriptApprovalDecideRequest, type ScriptApprovalParseResult, type ScriptApprovalRegisterRequest,
  type ScriptApprovalRegistered, type ScriptApprovalWaitRequest, type ScriptApprovalWaitResult, type ScriptApprovalWithdrawn,
  type ScriptApprovalWithdrawRequest
} from "../script-approvals.js";
import { StudioClientError, type StudioClient } from "./client.js";

const enc = encodeURIComponent;
const ROOT = "/studio/v1/script-approvals";

function checked<T>(parsed: ScriptApprovalParseResult<T>): T {
  if (!parsed.ok) throw new StudioClientError(400, "invalid_request", parsed.message, { field: parsed.field });
  return parsed.value;
}

/** Registers a script that waits for approval (POST /studio/v1/script-approvals). */
export async function registerScriptApproval(api: StudioClient, request: ScriptApprovalRegisterRequest): Promise<ScriptApprovalRegistered> {
  return api.send("POST", ROOT, checked(parseScriptApprovalRegisterRequest(request)));
}
/** Long-polls the approval (at most `waitMs`, 25000): answers when it leaves pending. */
export async function awaitScriptApproval(api: StudioClient, approvalId: string, request: ScriptApprovalWaitRequest): Promise<ScriptApprovalWaitResult> {
  return api.send("POST", `${ROOT}/${enc(approvalId)}/wait`, checked(parseScriptApprovalWaitRequest(request)));
}
/** The terminal card's decision through the server. */
export async function decideScriptApproval(api: StudioClient, approvalId: string, request: ScriptApprovalDecideRequest): Promise<ScriptApprovalDecided> {
  return api.send("POST", `${ROOT}/${enc(approvalId)}/decide`, checked(parseScriptApprovalDecideRequest(request)));
}
/** Takes the approval back (chat ended, cancelled, disconnected). */
export async function withdrawScriptApproval(api: StudioClient, approvalId: string, request: ScriptApprovalWithdrawRequest): Promise<ScriptApprovalWithdrawn> {
  return api.send("POST", `${ROOT}/${enc(approvalId)}/withdraw`, checked(parseScriptApprovalWithdrawRequest(request)));
}
