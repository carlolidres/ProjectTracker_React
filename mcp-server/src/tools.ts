import { z } from "zod";
import { READ_SCOPE } from "./access";
import { logToolCall, type ToolLog } from "./log";
import type { ReadDb } from "./supabase";
import { asRecord, eqFilter, orFilter, presentRow, quotedIlike, searchToken, summarizeArgs } from "./text";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const pageLimit = z.number().int().min(1).max(50).default(20);
const pageOffset = z.number().int().min(0).max(200).default(0);
const idText = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/, "Use letters, numbers, and . _ : - only.");

const PROJECT_LIST = "record_id,project_id,product_name,client_name,unique_batch,fg_month,cnf_status,protocol_status,final_status,project_owner,activity_type,updated_at,is_active";
const PROJECT_DETAIL = `${PROJECT_LIST},so_no,fg_code,mo_control_no,po_control_no,business_unit,cnf_reference,protocol_no,protocol_target_date,validation_report_no,validation_report_status,validation_report_target_date,endorsement_report_no,endorsement_report_status,change_description,remarks`;
const SUPPORT_LIST = "activity_id,project_id,activity_kind,product,status,target_date,non_process_description,is_active";
const TASK_LIST = "id,title,status,priority,start_date,due_date,project_id,group_id,updated_at,pm_projects(name),pm_groups(name)";

const listProjectsInput = z.object({
  search: z.string().trim().max(80).optional(),
  final_status: z.string().trim().max(40).optional(),
  include_inactive: z.boolean().default(false),
  limit: pageLimit,
  offset: pageOffset,
});

const getProjectInput = z.object({
  project_id: idText.optional(),
  record_id: idText.optional(),
}).refine((value) => Boolean(value.project_id) !== Boolean(value.record_id), {
  message: "Provide exactly one of project_id or record_id.",
});

const listTasksInput = z.object({
  project_id: z.string().uuid().optional(),
  status: z.enum(["Not Started", "Working on it", "Done", "Stuck"]).optional(),
  limit: pageLimit,
  offset: pageOffset,
});

const searchInput = z.object({
  query: z.string().trim().min(2).max(80),
  limit: z.number().int().min(1).max(20).default(10),
});

const whoamiInput = z.object({});

export interface ToolTextResult {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  input: z.ZodType;
  annotations: typeof READ_ONLY;
  run(args: unknown, db: ReadDb): Promise<unknown>;
}

export const TOOLS: ToolDef[] = [
  tool({
    name: "whoami",
    title: "Who am I",
    description: "Return the signed-in Project Tracker user, role, and account status. Visibility of other data follows that user's row-level security.",
    input: whoamiInput,
    async run(_args, db) {
      const user = await db.currentUser();
      const rows = await db.select({
        table: "profiles",
        select: "id,email,full_name,role,status,must_change_password",
        filters: { id: `eq.${user.id}` },
        limit: 1,
        offset: 0,
      });
      return { scope: READ_SCOPE, user, profile: rows[0] ? presentRow(rows[0]) : null };
    },
  }),
  tool({
    name: "list_projects",
    title: "List projects",
    description: "List CNF project lines the signed-in user may see. Each row is one PO line (record_id). Several lines can share one project_id. Read-only.",
    input: listProjectsInput,
    async run(args, db) {
      const input = listProjectsInput.parse(args);
      const filters: Record<string, string> = {};
      if (!input.include_inactive) filters.is_active = "eq.true";
      if (input.final_status) filters.final_status = eqFilter(input.final_status);
      if (input.search) filters.or = projectSearch(input.search);
      const rows = await db.select({
        table: "cnf_projects",
        select: PROJECT_LIST,
        filters,
        limit: input.limit,
        offset: input.offset,
        order: "updated_at.desc",
      });
      return page(rows.map(presentRow), input.limit, input.offset);
    },
  }),
  tool({
    name: "get_project",
    title: "Get project",
    description: "Fetch one CNF project by project_id (all of its PO lines, up to 50) or one line by record_id. Long text is shortened. Read-only.",
    input: getProjectInput,
    async run(args, db) {
      const input = getProjectInput.parse(args);
      const id = input.record_id ?? input.project_id;
      if (!id) throw new Error("Provide exactly one of project_id or record_id.");
      const filters = { [input.record_id ? "record_id" : "project_id"]: `eq.${id}` };
      const rows = await db.select({
        table: "cnf_projects",
        select: PROJECT_DETAIL,
        filters,
        limit: 50,
        offset: 0,
        order: "updated_at.desc",
      });
      return { row_grain: "po_line", returned: rows.length, truncated: rows.length === 50, rows: rows.map(presentRow) };
    },
  }),
  tool({
    name: "list_tasks",
    title: "List board tasks",
    description: "List Project board tasks (pm_board_tasks) the signed-in user may see. project_id is the board project UUID, not the CNF project_id. Read-only.",
    input: listTasksInput,
    async run(args, db) {
      const input = listTasksInput.parse(args);
      const filters: Record<string, string> = {};
      if (input.project_id) filters.project_id = `eq.${input.project_id}`;
      if (input.status) filters.status = eqFilter(input.status);
      const rows = await db.select({
        table: "pm_board_tasks",
        select: TASK_LIST,
        filters,
        limit: input.limit,
        offset: input.offset,
        order: "updated_at.desc",
      });
      return page(rows.map(flattenTask), input.limit, input.offset);
    },
  }),
  tool({
    name: "search",
    title: "Search",
    description: "Search CNF projects, support activities, and board task titles visible to the signed-in user. Read-only.",
    input: searchInput,
    async run(args, db) {
      const input = searchInput.parse(args);
      const token = searchToken(input.query);
      const limit = input.limit;
      const [projects, support, tasks] = await Promise.all([
        db.select({
          table: "cnf_projects",
          select: PROJECT_LIST,
          filters: { is_active: "eq.true", or: projectSearch(token) },
          limit,
          offset: 0,
          order: "updated_at.desc",
        }),
        db.select({
          table: "support_activities",
          select: SUPPORT_LIST,
          filters: {
            is_active: "eq.true",
            or: orFilter(["activity_id", "product", "activity_kind", "non_process_description"].map((column) => quotedIlike(column, token))),
          },
          limit,
          offset: 0,
          order: "updated_at.desc",
        }),
        db.select({
          table: "pm_board_tasks",
          select: TASK_LIST,
          filters: { or: orFilter([quotedIlike("title", token)]) },
          limit,
          offset: 0,
          order: "updated_at.desc",
        }),
      ]);
      return {
        query: token,
        projects: projects.map(presentRow),
        support_activities: support.map(presentRow),
        tasks: tasks.map(flattenTask),
      };
    },
  }),
];

export async function executeTool(
  name: string,
  raw: unknown,
  db: ReadDb,
  actor: { userId: string; email: string },
  log: (entry: ToolLog) => void = logToolCall,
): Promise<ToolTextResult> {
  const found = TOOLS.find((item) => item.name === name);
  if (!found) {
    log({ ...actor, tool: name, args: summarizeArgs(raw), ok: false });
    return errorResult("Unknown tool.");
  }
  const parsed = found.input.safeParse(raw ?? {});
  if (!parsed.success) {
    log({ ...actor, tool: name, args: summarizeArgs(raw), ok: false });
    return errorResult(parsed.error.issues.map((issue) => issue.message).join("; "));
  }
  try {
    const data = await found.run(parsed.data, db);
    log({ ...actor, tool: name, args: summarizeArgs(parsed.data), ok: true });
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  } catch (error) {
    log({ ...actor, tool: name, args: summarizeArgs(parsed.data), ok: false });
    return errorResult(error instanceof Error ? error.message : "Tool failed.");
  }
}

function tool(def: Omit<ToolDef, "annotations">): ToolDef {
  return { ...def, annotations: READ_ONLY };
}

function page(rows: Record<string, unknown>[], limit: number, offset: number) {
  return { limit, offset, returned: rows.length, truncated: rows.length === limit, rows };
}

function projectSearch(raw: string): string {
  const token = searchToken(raw);
  return orFilter(["project_id", "product_name", "client_name", "unique_batch", "so_no"].map((column) => quotedIlike(column, token)));
}

function flattenTask(row: Record<string, unknown>): Record<string, unknown> {
  return presentRow({
    id: row.id,
    title: row.title,
    status: row.status,
    priority: row.priority,
    start_date: row.start_date,
    due_date: row.due_date,
    project_id: row.project_id,
    project_name: nestedName(row.pm_projects),
    group_name: nestedName(row.pm_groups),
    updated_at: row.updated_at,
  });
}

function nestedName(value: unknown): string | null {
  const record = Array.isArray(value) ? asRecord(value[0]) : asRecord(value);
  return typeof record?.name === "string" ? record.name : null;
}

function errorResult(message: string): ToolTextResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}
