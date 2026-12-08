import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  assertRestWrite,
  assertWriteColumns,
  PROJECT_LINE_FIELDS,
  PROJECT_RETURN_COLUMNS,
  READ_SCOPE,
  WRITE_SCOPE,
} from "../src/access.ts";
import { createReadDb, type UserDb } from "../src/supabase.ts";
import { executeTool, TOOLS } from "../src/tools.ts";
import { updateProjectLineInput } from "../src/writes.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const TASK = "33333333-3333-4333-8333-333333333333";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const GROUP = "44444444-4444-4444-8444-444444444444";
const ACTOR = { userId: USER, email: "ada@example.com" };
const SCOPES = [READ_SCOPE, WRITE_SCOPE];

describe("ordinary writes", () => {
  test("keeps the read tools and adds only ordinary writes", () => {
    assert.deepEqual(TOOLS.map((tool) => tool.name), [
      "whoami",
      "list_projects",
      "get_project",
      "list_tasks",
      "search",
      "update_project_line",
      "add_task",
      "update_task",
    ]);
    assert.equal(TOOLS.some((tool) => /delete|archive|truncate|approve|sign|reject/i.test(tool.name)), false);
    for (const tool of TOOLS) {
      assert.equal(tool.annotations.destructiveHint, false);
      if (!tool.requiresWrite) assert.equal(tool.annotations.readOnlyHint, true);
    }
  });

  test("updates an ordinary project line and appends audit rows", async () => {
    const { db, calls } = memory({
      cnf_projects: [{
        record_id: "REC-1",
        project_id: "PRJ-1",
        is_active: true,
        product_name: "OLD",
        remarks: "keep",
      }],
    });
    const result = await executeTool("update_project_line", {
      record_id: "REC-1",
      fields: { product_name: "tablet", remarks: "Line note" },
    }, db, ACTOR, () => undefined, SCOPES);
    assert.equal(result.isError, undefined);
    const patch = calls.find((call) => call.op === "patch");
    assert.equal(patch?.table, "cnf_projects");
    assert.equal(patch?.values.product_name, "TABLET");
    assert.equal(patch?.values.remarks, "Line note");
    assert.equal(patch?.values.updated_by, ACTOR.email);
    assert.equal(patch?.values.cnf_status, undefined);
    assert.equal(patch?.values.is_active, undefined);
    assert.equal(patch?.select?.split(",").includes("created_by"), false);
    assert.equal(patch?.select?.split(",").includes("updated_by"), false);
    const audits = calls.filter((call) => call.op === "insert" && call.table === "audit_logs");
    assert.equal(audits.length, 2);
    assert.deepEqual(audits.map((call) => call.values.field_name), ["product_name", "remarks"]);
    assert.equal(audits[0]?.values.action, "UPDATE");
    assert.equal(audits[0]?.values.user_email, ACTOR.email);
    assert.equal(audits[0]?.values.old_value, "OLD");
    assert.equal(audits[1]?.values.new_value, "Line note");
    const body = JSON.parse(text(result)) as Record<string, unknown>;
    assert.equal(body.product_name, "TABLET");
    assert.equal(body.remarks, "Line note");
    assert.equal(body.created_by, undefined);
    assert.equal(body.updated_by, undefined);
  });

  test("rejects excluded project columns and status values without writing", async () => {
    const cases = [
      { fields: { cnf_status: "Approved" } },
      { fields: { final_status: "CLOSED" } },
      { fields: { protocol_status: "Signed" } },
      { fields: { validation_report_status: "Approved" } },
      { fields: { endorsement_report_status: "Rejected" } },
      { fields: { qrmr_status: "Closed" } },
      { fields: { is_active: false } },
      { fields: { created_by: "ada@example.com" } },
      { fields: { updated_by: "ada@example.com" } },
      { fields: { updated_at: "2026-01-01" } },
      { fields: { cnf_entries_json: "[]" } },
      { fields: { client_approval_target_date: "2026-01-01" } },
      { fields: { so_no: "SO-1" } },
      { fields: { remarks: "Approved" } },
      { fields: { remarks: "deleted" } },
      { fields: { product_name: "Done" } },
      { is_active: false, fields: { remarks: "ok" } },
      { delete: true, fields: { remarks: "ok" } },
    ];
    for (const input of cases) {
      const { db, calls } = memory({});
      const result = await executeTool("update_project_line", {
        record_id: "REC-1",
        ...input,
      }, db, ACTOR, () => undefined, SCOPES);
      assert.equal(result.isError, true, JSON.stringify(input));
      assert.equal(calls.length, 0, JSON.stringify(input));
    }
  });

  test("allows a remark that only mentions approval", async () => {
    const { db, calls } = memory({
      cnf_projects: [{ record_id: "REC-1", project_id: "PRJ-1", is_active: true, remarks: "" }],
    });
    const result = await executeTool("update_project_line", {
      record_id: "REC-1",
      fields: { remarks: "The client sent approval comments on Tuesday" },
    }, db, ACTOR, () => undefined, SCOPES);
    assert.equal(result.isError, undefined);
    assert.equal(calls.some((call) => call.op === "patch"), true);
  });

  test("does not edit an inactive project line", async () => {
    const { db, calls } = memory({
      cnf_projects: [{ record_id: "REC-1", project_id: "PRJ-1", is_active: false, remarks: "" }],
    });
    const result = await executeTool("update_project_line", {
      record_id: "REC-1",
      fields: { remarks: "still here" },
    }, db, ACTOR, () => undefined, SCOPES);
    assert.equal(result.isError, true);
    assert.match(text(result), /not active/);
    assert.equal(calls.some((call) => call.op === "patch"), false);
  });

  test("adds a Not Started task and rejects closure, status, owner, and delete", async () => {
    const { db, calls } = memory({
      pm_groups: [{ id: GROUP, name: "On-going", project_id: PROJECT }],
    });
    const result = await executeTool("add_task", {
      project_id: PROJECT,
      group_id: GROUP,
      title: "Protocol",
      description: "Draft the protocol",
      priority: "High",
    }, db, ACTOR, () => undefined, SCOPES);
    assert.equal(result.isError, undefined);
    const insert = calls.find((call) => call.op === "insert" && call.table === "pm_board_tasks");
    assert.equal(insert?.values.status, "Not Started");
    assert.equal(insert?.values.title, "Protocol");
    assert.equal(insert?.values.priority, "High");
    assert.equal(insert?.values.owner_id, undefined);
    assert.equal(insert?.values.is_active, undefined);
    const body = JSON.parse(text(result)) as Record<string, unknown>;
    assert.equal(body.status, "Not Started");
    assert.equal(body.title, "Protocol");
    assert.equal(body.owner_id, undefined);
    assert.equal(body.created_by, undefined);
    const audit = calls.find((call) => call.table === "audit_logs");
    assert.equal(audit?.values.action, "create");
    assert.equal(audit?.values.field_name, "task");
    assert.equal(audit?.values.new_value, "Protocol");

    for (const name of ["Done", "Client Approval", "Closed"]) {
      const closed = memory({ pm_groups: [{ id: GROUP, name, project_id: PROJECT }] });
      const denied = await executeTool("add_task", {
        project_id: PROJECT,
        group_id: GROUP,
        title: "Protocol",
      }, closed.db, ACTOR, () => undefined, SCOPES);
      assert.equal(denied.isError, true, name);
      assert.equal(closed.calls.some((call) => call.op === "insert"), false, name);
    }

    for (const extra of [
      { status: "Done" },
      { status: "Approved" },
      { status: "Not Started" },
      { owner_id: USER },
      { is_active: false },
      { start_date: "2026-01-01" },
      { parent_task_id: TASK },
      { title: "Done" },
    ]) {
      const blocked = memory({});
      const attempt = await executeTool("add_task", {
        project_id: PROJECT,
        group_id: GROUP,
        title: "Protocol",
        ...extra,
      }, blocked.db, ACTOR, () => undefined, SCOPES);
      assert.equal(attempt.isError, true, JSON.stringify(extra));
      assert.equal(blocked.calls.length, 0, JSON.stringify(extra));
    }
  });

  test("updates an open task and refuses status, group, permission, and audit fields", async () => {
    const { db, calls } = memory({
      pm_board_tasks: [{
        id: TASK,
        title: "Protocol",
        description: "",
        priority: "Medium",
        status: "Working on it",
        project_id: PROJECT,
        group_id: GROUP,
      }],
    });
    const result = await executeTool("update_task", {
      id: TASK,
      title: "Protocol draft",
      priority: "Low",
    }, db, ACTOR, () => undefined, SCOPES);
    assert.equal(result.isError, undefined);
    const patch = calls.find((call) => call.op === "patch");
    assert.equal(patch?.table, "pm_board_tasks");
    assert.equal(patch?.values.title, "Protocol draft");
    assert.equal(patch?.values.priority, "Low");
    assert.equal(patch?.values.updated_by, USER);
    assert.equal(patch?.values.status, undefined);
    assert.equal(patch?.values.owner_id, undefined);
    assert.equal(patch?.values.group_id, undefined);
    const body = JSON.parse(text(result)) as Record<string, unknown>;
    assert.equal(body.title, "Protocol draft");
    assert.equal(body.status, "Working on it");
    assert.equal(body.updated_by, undefined);

    for (const status of ["Done", "Approved", "Signed", "Rejected", "Closed"]) {
      const closed = memory({
        pm_board_tasks: [{ id: TASK, title: "Protocol", status, project_id: PROJECT }],
      });
      const denied = await executeTool("update_task", { id: TASK, title: "Nope" }, closed.db, ACTOR, () => undefined, SCOPES);
      assert.equal(denied.isError, true, status);
      assert.equal(closed.calls.some((call) => call.op === "patch"), false, status);
    }

    for (const extra of [
      { status: "Done" },
      { status: "Approved" },
      { group_id: GROUP },
      { owner_id: USER },
      { role: "admin" },
      { updated_by: USER },
      { is_active: false },
      { due_date: "2026-02-01" },
    ]) {
      const blocked = memory({});
      const attempt = await executeTool("update_task", {
        id: TASK,
        title: "Protocol",
        ...extra,
      }, blocked.db, ACTOR, () => undefined, SCOPES);
      assert.equal(attempt.isError, true, JSON.stringify(extra));
      assert.equal(blocked.calls.length, 0, JSON.stringify(extra));
    }
  });

  test("write tools do nothing without the write scope", async () => {
    const { db, calls } = memory({});
    const result = await executeTool("add_task", {
      project_id: PROJECT,
      group_id: GROUP,
      title: "Protocol",
    }, db, ACTOR, () => undefined, [READ_SCOPE]);
    assert.equal(result.isError, true);
    assert.match(text(result), /read only/);
    assert.equal(calls.length, 0);
  });

  test("the project-line schema is the ordinary allowlist", () => {
    const parsed = updateProjectLineInput.safeParse({
      record_id: "REC-1",
      fields: Object.fromEntries(PROJECT_LINE_FIELDS.map((field) => [field, "value"])),
    });
    assert.equal(parsed.success, true);
    assert.deepEqual([...PROJECT_LINE_FIELDS], [
      "business_unit",
      "change_description",
      "client_name",
      "fg_code",
      "order_quantity",
      "prod_ver",
      "product_name",
      "remarks",
      "uom",
    ]);
  });

  test("delete and approval writes never leave the process", async () => {
    assert.throws(() => assertRestWrite("DELETE", "/rest/v1/cnf_projects"));
    assert.throws(() => assertRestWrite("DELETE", "/rest/v1/pm_board_tasks"));
    assert.throws(() => assertRestWrite("DELETE", "/rest/v1/audit_logs"));
    assert.throws(() => assertRestWrite("PUT", "/rest/v1/cnf_projects"));
    assert.throws(() => assertRestWrite("POST", "/rest/v1/cnf_projects"));
    assert.throws(() => assertRestWrite("PATCH", "/rest/v1/audit_logs"));
    assert.throws(() => assertRestWrite("POST", "/rest/v1/support_activities"));
    assert.throws(() => assertRestWrite("POST", "/rest/v1/rpc/save_project"));
    assert.throws(() => assertWriteColumns("pm_board_tasks", { status: "Done" }, "patch"));
    assert.throws(() => assertWriteColumns("pm_board_tasks", {
      project_id: PROJECT,
      group_id: GROUP,
      title: "Protocol",
      status: "Approved",
    }, "insert"));
    assert.throws(() => assertWriteColumns("cnf_projects", { is_active: "false", remarks: "x" }, "patch"));
    assert.throws(() => assertWriteColumns("audit_logs", { old_value: "x" }, "patch"));

    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init?.method ?? "GET");
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    try {
      const db = createReadDb(config, "user-jwt");
      assert.equal("delete" in db, false);
      await assert.rejects(() => db.patch({
        table: "pm_board_tasks",
        filters: { id: `eq.${TASK}` },
        values: { status: "Done", updated_by: USER },
        select: "id,title,status",
      }));
      await assert.rejects(() => db.insert({
        table: "pm_board_tasks",
        values: {
          project_id: PROJECT,
          group_id: GROUP,
          title: "Protocol",
          status: "Done",
        },
        select: "id,title,status",
      }));
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(seen, []);
  });

  test("a project-line save uses the caller JWT and the anon key", async () => {
    const seen: Array<{ method: string; href: string; apikey: string; authorization: string; body: string }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = input instanceof Request ? input.url : String(input);
      const headers = new Headers(init?.headers);
      seen.push({
        method: init?.method ?? "GET",
        href,
        apikey: headers.get("apikey") ?? "",
        authorization: headers.get("authorization") ?? "",
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify([{ record_id: "REC-1", remarks: "Line note" }]), { status: 200 });
    }) as typeof fetch;
    try {
      const db = createReadDb(config, "user-jwt");
      await db.patch({
        table: "cnf_projects",
        filters: { record_id: "eq.REC-1" },
        values: {
          remarks: "Line note",
          updated_by: ACTOR.email,
          updated_at: "2026-12-08T00:00:00.000Z",
        },
        select: PROJECT_RETURN_COLUMNS.join(","),
      });
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(seen.length, 1);
    const call = seen[0];
    assert.ok(call);
    assert.equal(call.method, "PATCH");
    assert.equal(new URL(call.href).pathname, "/rest/v1/cnf_projects");
    assert.equal(call.apikey, "anon-public");
    assert.equal(call.authorization, "Bearer user-jwt");
    assert.equal(call.href.includes("rpc"), false);
    assert.equal(call.body.includes("service_role"), false);
    assert.equal(call.body.includes("is_active"), false);
  });

  test("reports an audit insert failure after the row is saved", async () => {
    const { db, calls } = memory({
      cnf_projects: [{ record_id: "REC-1", project_id: "PRJ-1", is_active: true, remarks: "" }],
    }, { auditFails: true });
    const result = await executeTool("update_project_line", {
      record_id: "REC-1",
      fields: { remarks: "Line note" },
    }, db, ACTOR, () => undefined, SCOPES);
    assert.equal(result.isError, true);
    assert.match(text(result), /audit record was not written/);
    assert.equal(calls.some((call) => call.op === "patch"), true);
  });
});

const config = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_ANON_KEY: "anon-public",
};

interface Call {
  op: "select" | "patch" | "insert";
  table: string;
  values: Record<string, string>;
  select?: string;
}

function text(result: { content: Array<{ text: string }> }): string {
  return result.content.map((part) => part.text).join("");
}

function memory(
  tables: Record<string, Record<string, unknown>[]>,
  options?: { auditFails?: boolean },
): { db: UserDb; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    db: {
      async select(spec) {
        calls.push({ op: "select", table: spec.table, values: {}, select: spec.select });
        return tables[spec.table] ?? [];
      },
      async patch(spec) {
        calls.push({ op: "patch", table: spec.table, values: spec.values, select: spec.select });
        const current = (tables[spec.table] ?? [])[0] ?? {};
        return [{ ...current, ...spec.values }];
      },
      async insert(spec) {
        calls.push({ op: "insert", table: spec.table, values: spec.values, select: spec.select });
        if (spec.table === "audit_logs") {
          if (options?.auditFails) throw new Error("audit down");
          return [];
        }
        return [{
          id: TASK,
          description: "",
          priority: "Medium",
          start_date: null,
          due_date: null,
          updated_at: "2026-12-08T00:00:00.000Z",
          ...spec.values,
        }];
      },
      async currentUser() {
        return { id: USER, email: ACTOR.email };
      },
    },
  };
}
