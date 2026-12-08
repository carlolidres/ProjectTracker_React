export const READ_SCOPE = "mcp:read";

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
