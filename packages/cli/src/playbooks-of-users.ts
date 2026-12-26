/**
 * Playbooks that name no user and are made of a named user's tasks. `omega evolve --apply` made such ones, and so did a chat without
 * `--user` of an earlier version. A chat holds one back while a task it is made of is there (chat/chat-user-memory.ts), so it goes
 * when that task is erased or deleted: nothing would say any more whose words it has.
 */
import type { MemoryRecord } from "@omega/core";
import { extractActionEpisodeFromRecord, extractPlaybookFromRecord } from "@omega/memory";
import { ownField } from "./own-fields.js";

function namesUser(record: MemoryRecord): boolean {
  const owner: unknown = ownField(record, "ownerId");
  return typeof owner === "string" && owner !== "";
}

/** A task by its own id, which is of its text only, with the place it was done in. */
function taskPlace(record: MemoryRecord, task: string): string {
  return JSON.stringify([ownField(record, "orgId"), ownField(record, "workspaceId"), task]);
}

function tasksOf(record: MemoryRecord): readonly string[] {
  const playbook = extractPlaybookFromRecord(record);
  const tasks: unknown = playbook && ownField(playbook, "provenanceEpisodeIds");
  return Array.isArray(tasks) ? tasks.map(String) : [];
}

/** Those of `stored` that are made of a task among `going`, whoever did it, and are not in it themselves. */
export function everyPlaybookMadeOf(
  stored: readonly MemoryRecord[],
  going: readonly MemoryRecord[],
): readonly MemoryRecord[] {
  const tasks = new Set<string>();
  for (const record of going) {
    const task = extractActionEpisodeFromRecord(record)?.episodeId;
    if (task !== undefined) tasks.add(taskPlace(record, task));
  }
  if (tasks.size === 0) return [];
  const ids = new Set(going.map(({ id }) => id));
  return stored.filter(
    (record) =>
      !ids.has(record.id) &&
      tasksOf(record).some((task) => tasks.has(taskPlace(record, task))),
  );
}

/** The same, and they name no user. */
export function playbooksMadeOf(
  stored: readonly MemoryRecord[],
  going: readonly MemoryRecord[],
): readonly MemoryRecord[] {
  return everyPlaybookMadeOf(stored, going).filter((record) => !namesUser(record));
}

/** Those of `stored` that are made of a named user's task among `going`, and are not in it themselves. */
export function playbooksOfUsers(
  stored: readonly MemoryRecord[],
  going: readonly MemoryRecord[],
): readonly MemoryRecord[] {
  const ids = new Set(going.map(({ id }) => id));
  return playbooksMadeOf(stored, going.filter(namesUser)).filter(({ id }) => !ids.has(id));
}

export function isPlaybook(record: MemoryRecord): boolean {
  return extractPlaybookFromRecord(record) !== undefined;
}

/** A playbook that names no user: only the tasks it is made of say whose words it has. */
export function isNamelessPlaybook(record: MemoryRecord): boolean {
  return isPlaybook(record) && !namesUser(record);
}

/** What stands in place of a task in a playbook that was imported as a skill. */
const IMPORTED_SKILL = "gbrain-skill:";

/** Whether every task that `playbook` is made of is among `stored`. */
export function hasItsTasks(playbook: MemoryRecord, stored: readonly MemoryRecord[]): boolean {
  const there = new Set<string>();
  for (const record of stored) {
    const task = extractActionEpisodeFromRecord(record)?.episodeId;
    if (task !== undefined) there.add(taskPlace(record, task));
  }
  return tasksOf(playbook)
    .filter((task) => !task.startsWith(IMPORTED_SKILL))
    .every((task) => there.has(taskPlace(playbook, task)));
}

/** `records` with the playbooks first, so that an erase that is stopped in between leaves none without the task it is made of. */
export function playbooksFirst(records: readonly MemoryRecord[]): readonly MemoryRecord[] {
  return [...records.filter(isPlaybook), ...records.filter((record) => !isPlaybook(record))];
}

/** For the answer of a delete by id. */
export function alsoDeletedLine(count: number): string {
  return `also deleted: ${count} playbook${count === 1 ? "" : "s"} that ${count === 1 ? "was" : "were"} made of it and named no user`;
}
