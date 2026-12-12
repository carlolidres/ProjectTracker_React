import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { accountBlockReason } from "../src/access.ts";
import { accessTokenTtlSeconds, openJson, sealJson } from "../src/session.ts";
import type { SelectSpec, UserDb } from "../src/supabase.ts";
import { escapeHtml, summarizeArgs } from "../src/text.ts";
import { executeTool, TOOLS } from "../src/tools.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const ACTOR = { userId: USER, email: "ada@example.com" };

describe("tools", () => {
  test("keeps the read-only tools", () => {
    const names = TOOLS.map((tool) => tool.name);
    for (const name of ["whoami", "list_projects", "get_project", "list_tasks", "search"]) {
      assert.ok(names.includes(name));
      const tool = TOOLS.find((item) => item.name === name);
      assert.equal(tool?.annotations.readOnlyHint, true);
      assert.equal(tool?.annotations.destructiveHint, false);
      assert.equal(tool?.requiresWrite, false);
    }
  });

  test("whoami reads the signed-in profile", async () => {
    const { db, calls } = fake([{ id: USER, email: "ada@example.com", role: "view", status: "active" }]);
    const result = await executeTool("whoami", {}, db, ACTOR, () => undefined);
    assert.equal(result.isError, undefined);
    assert.equal(calls[0]?.table, "profiles");
    assert.match(text(result), /ada@example.com/);
  });

  test("list_projects pages active lines and caps the limit", async () => {
    const { db, calls } = fake([{ project_id: "PROJ-1", product_name: "Tablet" }]);
    const result = await executeTool("list_projects", {}, db, ACTOR, () => undefined);
    assert.equal(calls[0]?.table, "cnf_projects");
    assert.equal(calls[0]?.filters.is_active, "eq.true");
    assert.equal(calls[0]?.limit, 20);
    assert.match(text(result), /PROJ-1/);

    const rejected = fake([]);
    const invalid = await executeTool("list_projects", { limit: 500 }, rejected.db, ACTOR, () => undefined);
    assert.equal(invalid.isError, true);
    assert.equal(rejected.calls.length, 0);
  });

  test("get_project accepts one id and rejects injection characters", async () => {
    const { db, calls } = fake([{ record_id: "ROW-1", change_description: "x".repeat(500) }]);
    const result = await executeTool("get_project", { project_id: "PROJ-2026-001" }, db, ACTOR, () => undefined);
    assert.equal(calls[0]?.filters.project_id, "eq.PROJ-2026-001");
    assert.ok(text(result).length < 800);

    const both = fake([]);
    const invalid = await executeTool("get_project", { project_id: "PROJ-1", record_id: "ROW-1" }, both.db, ACTOR, () => undefined);
    assert.equal(invalid.isError, true);
    assert.equal(both.calls.length, 0);

    const injected = await executeTool("get_project", { project_id: "PROJ-1,is_active.eq.false" }, fake([]).db, ACTOR, () => undefined);
    assert.equal(injected.isError, true);
  });

  test("list_tasks filters board tasks", async () => {
    const { db, calls } = fake([{
      id: "task-1",
      title: "Protocol",
      status: "Working on it",
      pm_projects: { name: "Board A" },
      pm_groups: { name: "On-going" },
    }]);
    const result = await executeTool("list_tasks", {
      project_id: "22222222-2222-4222-8222-222222222222",
      status: "Working on it",
      limit: 5,
    }, db, ACTOR, () => undefined);
    assert.equal(calls[0]?.table, "pm_board_tasks");
    assert.equal(calls[0]?.filters.status, 'eq."Working on it"');
    assert.match(text(result), /Board A/);
  });

  test("search reads projects, support, and tasks without raw wildcards", async () => {
    const { db, calls } = fake([{ project_id: "PROJ-9" }]);
    const result = await executeTool("search", { query: "batch*,()" }, db, ACTOR, () => undefined);
    assert.deepEqual(calls.map((call) => call.table), ["cnf_projects", "support_activities", "pm_board_tasks"]);
    assert.match(calls[0]?.filters.or ?? "", /ilike\."\*batch\*"/);
    assert.equal((calls[0]?.filters.or ?? "").includes("*,"), false);
    assert.equal(result.isError, undefined);

    const empty = await executeTool("search", { query: "*" }, fake([]).db, ACTOR, () => undefined);
    assert.equal(empty.isError, true);
  });

  test("logs the caller and redacts secrets", async () => {
    const entries: Array<{ args: unknown; tool: string; userId: string }> = [];
    await executeTool("list_projects", { password: "hunter2", limit: "nope" }, fake([]).db, ACTOR, (entry) => {
      entries.push(entry);
    });
    assert.equal(entries[0]?.tool, "list_projects");
    assert.equal(entries[0]?.userId, USER);
    assert.equal(JSON.stringify(entries[0]?.args).includes("hunter2"), false);
    assert.deepEqual(summarizeArgs({ supabaseAccessToken: "abc", search: "tablet" }), {
      supabaseAccessToken: "[redacted]",
      search: "tablet",
    });
  });
});

describe("guards", () => {
  test("inactive accounts are blocked before a grant", () => {
    assert.equal(accountBlockReason(null), "No Project Tracker profile exists for this user.");
    assert.match(accountBlockReason({ status: "pending" }) ?? "", /not active/);
    assert.equal(accountBlockReason({ status: "active" }), null);
  });

  test("access tokens expire before the Supabase session", () => {
    const now = 1_000_000;
    assert.equal(accessTokenTtlSeconds(now + 1000, now), 880);
    assert.equal(accessTokenTtlSeconds(now + 30, now), 60);
  });

  test("sealed sign-in round-trips", async () => {
    const secret = "a".repeat(32);
    const sealed = await sealJson(secret, { userId: USER, supabaseRefreshToken: "refresh" });
    const opened = await openJson<{ userId: string }>(secret, sealed);
    assert.equal(opened.userId, USER);
    assert.equal(sealed.includes("refresh"), false);
  });

  test("escapes consent text", () => {
    assert.equal(escapeHtml(`<script>"'`), "&#60;script&#62;&#34;&#39;");
  });
});

function text(result: { content: Array<{ text: string }> }): string {
  return result.content.map((part) => part.text).join("");
}

function fake(rows: Record<string, unknown>[]): { db: UserDb; calls: SelectSpec[] } {
  const calls: SelectSpec[] = [];
  return {
    calls,
    db: {
      async select(spec) {
        calls.push(spec);
        return rows;
      },
      async currentUser() {
        return { id: USER, email: "ada@example.com" };
      },
      async patch() {
        throw new Error("unexpected write");
      },
      async insert() {
        throw new Error("unexpected write");
      },
    },
  };
}
