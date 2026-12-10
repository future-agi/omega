// The scripted models the README flagship runs against: one planner and one model for every team
// member. Each reply is computed from the request the runtime sent, so what a member knows is what
// the runtime handed it: its subtask, and the output of the subtask it depends on.
//
// The script: the planner splits every goal into three subtasks (collect the logs, name the cause,
// write the fix). The member who names the cause first blames the database, quoting the busiest pool
// line, a real line that comes after the first 500: a symptom, not the cause. A helper team's goal
// carries your check's rejection; its member then quotes the latest line before the first 500.
import type { ModelProvider, ModelRequest } from "@omega/core";
import { LOGS } from "./incident-team.ts";

/** A model provider that answers with `reply(request)` and records every request it was sent. */
export interface ScriptedModel extends ModelProvider {
  readonly requests: ModelRequest[];
}

export function scripted(id: string, reply: (text: string) => string): ScriptedModel {
  const requests: ModelRequest[] = [];
  return {
    id,
    supports: ["text"],
    requests,
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      return { content: reply(lastUserText(request)) };
    }
  };
}

export function lastUserText(request: ModelRequest): string {
  const content = request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
  return typeof content === "string" ? content : JSON.stringify(content);
}

/** The planner's decomposition for a goal. The runtime puts the goal on a "Society goal:" line. */
export function plan(goal: string) {
  return {
    mode: "society",
    rationale: "collect the evidence, name the cause, then fix it",
    subtasks: [
      { id: "logs", objective: "Collect the log lines around the first 500", role: "explore", dependsOn: [], successCriterion: "the raw log lines" },
      { id: "cause", objective: `Name the cause and quote the log line that shows it. Goal: ${goal}`, role: "review", dependsOn: ["logs"], successCriterion: "one CAUSE line and one QUOTE line" },
      { id: "fix", objective: "Write the fix for that cause", role: "implement", dependsOn: ["cause"], successCriterion: "one FIX line" }
    ]
  };
}

const CAUSE: Record<string, string> = {
  db: "the database ran out of connections",
  deploy: "deploy d-4812 set the payment timeout to 0 ms"
};
const FIX: Record<string, string> = {
  db: "raise the database pool to 200 connections",
  deploy: "revert d-4812"
};

/** One member's reply: the subtask's objective is the first line, then what the runtime handed over. */
export function work(objective: string, handedOver: string): string {
  const lines = handedOver.split("\n").filter((line) => /^\d\d:\d\d:\d\d \w+ /.test(line));
  if (objective.startsWith("Collect the log lines")) return LOGS.join("\n");
  if (objective.startsWith("Name the cause")) {
    const firstError = lines.find((line) => line.includes(" 500"))?.slice(0, 8) ?? "";
    const quote = objective.includes("verification failed") // your check's reason, carried by the goal
      ? lines.filter((line) => line.slice(0, 8) < firstError).at(-1)
      : lines.filter((line) => line.includes(" pool ")).sort().at(-1);
    const source = quote?.split(" ")[1] ?? "";
    return `CAUSE ${CAUSE[source] ?? "unknown"}\nQUOTE "${quote ?? ""}"`;
  }
  if (objective.startsWith("Write the fix")) {
    const cause = /^CAUSE (.+)$/m.exec(handedOver)?.[1];
    const source = Object.keys(CAUSE).find((key) => CAUSE[key] === cause);
    return `FIX ${source === undefined ? "none" : FIX[source]}`;
  }
  throw new Error(`no scripted reply for subtask: ${objective}`);
}

export function createPlanner(): ScriptedModel {
  return scripted("scripted-planner", (text) => {
    const goal = /^Society goal: (.*)$/m.exec(text)?.[1];
    if (goal === undefined) throw new Error(`the planner was asked for no goal: ${text.slice(0, 80)}`);
    return JSON.stringify(plan(goal));
  });
}

export function createMembers(): ScriptedModel {
  return scripted("scripted-members", (text) => {
    const [objective = "", ...rest] = text.split("\n");
    return work(objective, rest.join("\n"));
  });
}
