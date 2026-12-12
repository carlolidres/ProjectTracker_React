import { z } from "zod";
import {
  isBlockedStatusValue,
  PROJECT_LINE_FIELDS,
  PROJECT_RETURN_COLUMNS,
  TASK_RETURN_COLUMNS,
} from "./access";
import type { UserDb } from "./supabase";

const PROJECT_KEYS = new Set<string>(PROJECT_LINE_FIELDS);
const ADD_TASK_KEYS = new Set(["project_id", "group_id", "title", "description", "priority"]);
const UPDATE_TASK_KEYS = new Set(["id", "title", "description", "priority"]);
const OPEN_TASK_STATUS = new Set(["Not Started", "Working on it", "Stuck"]);
const CLOSED_GROUP = /\b(done|closed|close|complete|completed|approved|approval|signed|rejected|deleted|cancelled|canceled|archived)\b/i;
const PROJECT_SELECT = PROJECT_RETURN_COLUMNS.join(",");
const TASK_SELECT = TASK_RETURN_COLUMNS.join(",");

const idText = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/, "Use letters, numbers, and . _ : - only.");
const shortText = (max: number) => z.string().trim().max(max);
const priority = z.enum(["Low", "Medium", "High"]);

export interface Actor {
  userId: string;
  email: string;
}

export const updateProjectLineInput = z.object({
  record_id: idText,
  fields: z.object({
    business_unit: shortText(40).optional(),
    change_description: shortText(8000).optional(),
    client_name: shortText(200).optional(),
    fg_code: shortText(80).optional(),
    order_quantity: shortText(80).optional(),
    prod_ver: shortText(80).optional(),
    product_name: shortText(200).optional(),
    remarks: shortText(8000).optional(),
    uom: shortText(40).optional(),
  }).strict(),
}).strict().refine((value) => Object.keys(value.fields).length > 0, {
  message: "Provide at least one field.",
});

export const addTaskInput = z.object({
  project_id: z.string().uuid(),
  group_id: z.string().uuid(),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(8000).optional(),
  priority: priority.optional(),
}).strict();

export const updateTaskInput = z.object({
  id: z.string().uuid(),
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().max(8000).optional(),
  priority: priority.optional(),
}).strict().refine((value) => value.title !== undefined || value.description !== undefined || value.priority !== undefined, {
  message: "Provide at least one field.",
});

export function guardProjectLine(raw: unknown): string | null {
  const body = asObject(raw);
  if (!body) return "Provide an object.";
  const extra = unexpected(body, new Set(["record_id", "fields"]));
  if (extra.length) return notEditable(extra);
  if (body.fields === undefined) return null;
  const fields = asObject(body.fields);
  if (!fields) return "Provide fields as an object.";
  const bad = unexpected(fields, PROJECT_KEYS);
  if (bad.length) return notEditable(bad);
  return blockedValues(fields);
}

export function guardAddTask(raw: unknown): string | null {
  const body = asObject(raw);
  if (!body) return "Provide an object.";
  const extra = unexpected(body, ADD_TASK_KEYS);
  if (extra.length) return notEditable(extra);
  return blockedValues(body);
}

export function guardUpdateTask(raw: unknown): string | null {
  const body = asObject(raw);
  if (!body) return "Provide an object.";
  const extra = unexpected(body, UPDATE_TASK_KEYS);
  if (extra.length) return notEditable(extra);
  return blockedValues(body);
}

export function isClosedGroupName(name: string): boolean {
  return CLOSED_GROUP.test(name.trim());
}

export async function updateProjectLine(
  db: UserDb,
  actor: Actor,
  input: z.infer<typeof updateProjectLineInput>,
): Promise<Record<string, unknown>> {
  const next = normalizeProjectFields(input.fields);
  const existing = await db.select({
    table: "cnf_projects",
    select: PROJECT_SELECT,
    filters: { record_id: `eq.${input.record_id}` },
    limit: 1,
    offset: 0,
  });
  const row = existing[0];
  if (!row) throw new Error("That project line is not available.");
  if (row.is_active === false || row.is_active === "false") throw new Error("That project line is not active.");
  const changed = changedFields(row, next);
  if (!Object.keys(changed).length) return pick(row, PROJECT_RETURN_COLUMNS);
  const saved = await db.patch({
    table: "cnf_projects",
    filters: { record_id: `eq.${input.record_id}` },
    values: {
      ...changed,
      updated_by: actorEmail(actor),
      updated_at: new Date().toISOString(),
    },
    select: PROJECT_SELECT,
  });
  const updated = saved[0];
  if (!updated) throw new Error("That project line is not available.");
  await auditChanges(db, actor, {
    module: "Projects",
    action: "UPDATE",
    recordId: input.record_id,
    projectId: text(row.project_id),
    changed,
    previous: row,
    remarks: "Field updated via Project Tracker MCP",
  });
  return pick(updated, PROJECT_RETURN_COLUMNS);
}

export async function addTask(
  db: UserDb,
  actor: Actor,
  input: z.infer<typeof addTaskInput>,
): Promise<Record<string, unknown>> {
  const groups = await db.select({
    table: "pm_groups",
    select: "id,name,project_id",
    filters: { id: `eq.${input.group_id}` },
    limit: 1,
    offset: 0,
  });
  const group = groups[0];
  if (!group) throw new Error("That group is not available.");
  if (text(group.project_id) !== input.project_id) throw new Error("That group is not on this project.");
  const name = text(group.name);
  if (!name || isClosedGroupName(name)) throw new Error("That group is a closed or approval step.");
  const values: Record<string, string> = {
    project_id: input.project_id,
    group_id: input.group_id,
    title: input.title,
    status: "Not Started",
  };
  if (input.description !== undefined) values.description = input.description;
  if (input.priority !== undefined) values.priority = input.priority;
  const saved = await db.insert({ table: "pm_board_tasks", values, select: TASK_SELECT });
  const task = saved[0];
  if (!task || text(task.status) !== "Not Started") throw new Error("The task was not created as Not Started.");
  await auditChanges(db, actor, {
    module: "Project Management",
    action: "create",
    recordId: text(task.id),
    projectId: input.project_id,
    changed: { task: input.title },
    previous: {},
    remarks: "Created task via Project Tracker MCP",
  });
  return pick(task, TASK_RETURN_COLUMNS);
}

export async function updateTask(
  db: UserDb,
  actor: Actor,
  input: z.infer<typeof updateTaskInput>,
): Promise<Record<string, unknown>> {
  const existing = await db.select({
    table: "pm_board_tasks",
    select: TASK_SELECT,
    filters: { id: `eq.${input.id}` },
    limit: 1,
    offset: 0,
  });
  const row = existing[0];
  if (!row) throw new Error("That task is not available.");
  if (!OPEN_TASK_STATUS.has(text(row.status))) {
    throw new Error("Only tasks that are Not Started, Working on it, or Stuck can be edited.");
  }
  const next: Record<string, string> = {};
  if (input.title !== undefined) next.title = input.title;
  if (input.description !== undefined) next.description = input.description;
  if (input.priority !== undefined) next.priority = input.priority;
  const changed = changedFields(row, next);
  if (!Object.keys(changed).length) return pick(row, TASK_RETURN_COLUMNS);
  const saved = await db.patch({
    table: "pm_board_tasks",
    filters: { id: `eq.${input.id}` },
    values: { ...changed, updated_by: actor.userId },
    select: TASK_SELECT,
  });
  const updated = saved[0];
  if (!updated) throw new Error("That task is not available.");
  if ("status" in updated && !OPEN_TASK_STATUS.has(text(updated.status))) {
    throw new Error("The task status changed and was not kept.");
  }
  await auditChanges(db, actor, {
    module: "Project Management",
    action: "update",
    recordId: input.id,
    projectId: text(row.project_id),
    changed,
    previous: row,
    remarks: "Field updated via Project Tracker MCP",
  });
  return pick(updated, TASK_RETURN_COLUMNS);
}

function normalizeProjectFields(fields: z.infer<typeof updateProjectLineInput>["fields"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of PROJECT_LINE_FIELDS) {
    const value = fields[key];
    if (value === undefined) continue;
    out[key] = key === "product_name" ? value.toUpperCase() : value;
  }
  return out;
}

function changedFields(row: Record<string, unknown>, next: Record<string, string>): Record<string, string> {
  const changed: Record<string, string> = {};
  for (const [key, value] of Object.entries(next)) {
    if (text(row[key]) !== value) changed[key] = value;
  }
  return changed;
}

async function auditChanges(
  db: UserDb,
  actor: Actor,
  entry: {
    module: string;
    action: string;
    recordId: string;
    projectId: string;
    changed: Record<string, string>;
    previous: Record<string, unknown>;
    remarks: string;
  },
): Promise<void> {
  // ponytail: each audit row is its own request. A shared transaction would need an RPC, and RPCs stay closed.
  try {
    for (const [field, value] of Object.entries(entry.changed)) {
      await db.insert({
        table: "audit_logs",
        values: {
          user_email: actorEmail(actor),
          module: entry.module,
          action: entry.action,
          record_id: entry.recordId,
          project_id: entry.projectId || "N/A",
          field_name: field,
          old_value: text(entry.previous[field]).slice(0, 8000),
          new_value: value.slice(0, 8000),
          remarks: entry.remarks,
        },
      });
    }
  } catch {
    throw new Error("Saved, but the audit record was not written.");
  }
}

function actorEmail(actor: Actor): string {
  return actor.email || actor.userId;
}

function pick(row: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in row) out[key] = row[key];
  }
  return out;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function unexpected(value: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function notEditable(keys: string[]): string {
  return `Not editable: ${keys.join(", ")}.`;
}

function blockedValues(values: Record<string, unknown>): string | null {
  for (const value of Object.values(values)) {
    if (typeof value === "boolean" || isBlockedStatusValue(value)) return "That value is not allowed.";
  }
  return null;
}
