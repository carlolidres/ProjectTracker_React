export const READ_SCOPE = "mcp:read";
export const WRITE_SCOPE = "mcp:write";

/** Whole-value status words. A longer note that merely contains one of these words is still allowed. */
export const BLOCKED_STATUS_VALUE = /^(approved|signed|rejected|closed|deleted|cancelled|canceled|done|archived)$/i;

export const PROJECT_LINE_FIELDS = [
  "business_unit",
  "change_description",
  "client_name",
  "fg_code",
  "order_quantity",
  "prod_ver",
  "product_name",
  "remarks",
  "uom",
] as const;

export const PROJECT_RETURN_COLUMNS = [
  "record_id",
  "project_id",
  "is_active",
  ...PROJECT_LINE_FIELDS,
  "updated_at",
] as const;

export const TASK_RETURN_COLUMNS = [
  "id",
  "title",
  "description",
  "priority",
  "status",
  "project_id",
  "group_id",
  "start_date",
  "due_date",
  "updated_at",
] as const;

const PROJECT_PATCH_COLUMNS = [...PROJECT_LINE_FIELDS, "updated_by", "updated_at"] as const;
const TASK_PATCH_COLUMNS = ["title", "description", "priority", "updated_by"] as const;
const TASK_INSERT_COLUMNS = ["project_id", "group_id", "title", "description", "priority", "status"] as const;
const AUDIT_INSERT_COLUMNS = [
  "user_email",
  "module",
  "action",
  "record_id",
  "project_id",
  "field_name",
  "old_value",
  "new_value",
  "remarks",
] as const;

const WRITE_METHODS: Record<string, readonly ("POST" | "PATCH")[]> = {
  cnf_projects: ["PATCH"],
  pm_board_tasks: ["POST", "PATCH"],
  audit_logs: ["POST"],
};

const RETURN_COLUMNS: Record<string, readonly string[]> = {
  cnf_projects: PROJECT_RETURN_COLUMNS,
  pm_board_tasks: TASK_RETURN_COLUMNS,
};

const PATCH_COLUMNS: Record<string, readonly string[]> = {
  cnf_projects: PROJECT_PATCH_COLUMNS,
  pm_board_tasks: TASK_PATCH_COLUMNS,
};

const INSERT_COLUMNS: Record<string, readonly string[]> = {
  pm_board_tasks: TASK_INSERT_COLUMNS,
  audit_logs: AUDIT_INSERT_COLUMNS,
};

const SCANNED_VALUES = new Set<string>([...PROJECT_LINE_FIELDS, "title", "description", "priority"]);
const PRIORITIES = new Set(["Low", "Medium", "High"]);

export function isBlockedStatusValue(value: unknown): boolean {
  return typeof value === "string" && BLOCKED_STATUS_VALUE.test(value.trim());
}

export const ALLOWED_TABLES = [
  "cnf_projects",
  "support_activities",
  "pm_board_tasks",
  "pm_projects",
  "pm_groups",
  "profiles",
] as const;

export type AllowedTable = (typeof ALLOWED_TABLES)[number];

const AUTH_TOKEN_PATH = "/auth/v1/token";

export function accountBlockReason(profile: { status?: string } | null): string | null {
  if (!profile) return "No Project Tracker profile exists for this user.";
  if (profile.status !== "active") return "This account is not active in Project Tracker.";
  return null;
}

export function assertAllowedTable(table: string): asserts table is AllowedTable {
  if (!ALLOWED_TABLES.includes(table as AllowedTable)) {
    throw new Error("That table is not available.");
  }
}

export function assertAuthTokenRequest(method: string, path: string): void {
  if (method !== "POST" || path !== AUTH_TOKEN_PATH) {
    throw new Error("Supabase auth calls are limited to the token endpoint.");
  }
}

export function assertAuthUserRead(method: string, path: string): void {
  if (method !== "GET" || path !== "/auth/v1/user") {
    throw new Error("User confirmation is limited to the auth user endpoint.");
  }
}

export function assertRestRead(method: string, path: string): void {
  if (method !== "GET") throw new Error("Database calls are read-only.");
  if (!path.startsWith("/rest/v1/")) throw new Error("Database calls must use the REST API.");
  if (path.includes("/rpc/") || path.includes("/rpc")) throw new Error("Database functions are not available.");
}

export function assertRestWrite(method: string, path: string): void {
  if (method === "DELETE" || method === "PUT") throw new Error("Deletes are not available.");
  if (method !== "POST" && method !== "PATCH") throw new Error("That write is not available.");
  if (!path.startsWith("/rest/v1/") || path.includes("/rpc")) throw new Error("Database functions are not available.");
  const table = path.slice("/rest/v1/".length);
  const allowed = WRITE_METHODS[table];
  if (!table || table.includes("/") || !allowed?.includes(method)) throw new Error("That write is not available.");
}

export function assertPatchTarget(table: string, filters: Record<string, string>): void {
  const entries = Object.entries(filters);
  if (entries.length !== 1) throw new Error("That write is not available.");
  const [key, value] = entries[0] ?? [];
  const expected = table === "cnf_projects" ? "record_id" : "id";
  if (table !== "cnf_projects" && table !== "pm_board_tasks") throw new Error("That write is not available.");
  if (key !== expected || !value || !/^eq\.[A-Za-z0-9._:-]{1,80}$/.test(value)) {
    throw new Error("That write is not available.");
  }
}

export function assertReturnColumns(table: string, select: string): void {
  const allowed = RETURN_COLUMNS[table];
  const columns = select.split(",");
  if (!allowed || columns.length === 0 || columns.some((column) => !allowed.includes(column))) {
    throw new Error("That field is not available.");
  }
}

export function assertWriteColumns(table: string, values: Record<string, unknown>, mode: "insert" | "patch"): void {
  const allowed = mode === "insert" ? INSERT_COLUMNS[table] : PATCH_COLUMNS[table];
  if (!allowed) throw new Error("That write is not available.");
  const keys = Object.keys(values);
  if (keys.some((key) => !allowed.includes(key))) throw new Error("That field is not editable.");
  if (Object.values(values).some((value) => typeof value !== "string")) throw new Error("That value is not allowed.");
  if (table === "pm_board_tasks" && mode === "insert" && values.status !== "Not Started") {
    throw new Error("New tasks start as Not Started.");
  }
  if ("priority" in values && !PRIORITIES.has(String(values.priority))) {
    throw new Error("Priority must be Low, Medium, or High.");
  }
  for (const [key, value] of Object.entries(values)) {
    if (SCANNED_VALUES.has(key) && isBlockedStatusValue(value)) throw new Error("That value is not allowed.");
  }
}
