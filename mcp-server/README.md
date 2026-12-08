# Project Tracker MCP (DEV)

Remote MCP server for the Project Tracker DEV database. ChatGPT, n8n, and Grok Bot sign in as a real app user. Every call uses that user's Supabase JWT and the anon key, so the existing row-level security decides what they can read or change.

Reads are unchanged. New tools can add a board task and update a small set of ordinary fields. They cannot delete, and they cannot approve, sign, reject, close, or change permissions. A connection that was allowed before this change stays read-only until that user signs in again and chooses **Allow access**.

This folder does not change the React app, Supabase schema, RLS policies, roles, approvals, e-signatures, or the audit trail. An ordinary edit appends a new `audit_logs` row through the caller's existing insert permission. It does not update or delete audit history. That insert is a second request. If it fails, the field change is already saved and the tool says so. PostgREST cannot put both in one transaction without a database function, and those stay closed.

## Why Cloudflare Workers

ChatGPT, n8n, and Grok Bot expect a remote MCP server: Streamable HTTP plus OAuth 2.1 (PKCE, dynamic client registration, and client metadata documents). Cloudflare's `workers-oauth-provider` already implements that, and `agents` serves the stateless Streamable HTTP handler. Both run on the Workers free tier with one KV namespace. A Supabase Edge Function would mean rebuilding that OAuth server, so the Worker is the smaller fit.

The Worker does not use Durable Objects. It does not use the Supabase service role key.

## Cost

$0 when the Cloudflare account stays on the Workers Free plan.

Included limits that matter here: 100,000 Worker requests per day, 10 ms of CPU per request, and KV at 100,000 reads, 1,000 writes, and 1,000 deletes per day. Past a free-plan limit, that operation fails until the next UTC day. It does not add a charge. Do not upgrade the account to Workers Paid for this server. Do not add a paid log destination, Durable Object, or other paid binding.

Tool-call logs are Workers Logs in the Cloudflare dashboard (Observability on this Worker). No extra service.

## Tools

Read results are capped (default 20, max 50, offset max 200). Search max 20 per kind. Write tools return one row.

| Tool | Access | Notes |
|---|---|---|
| `whoami` | read | Signed-in user and profile |
| `list_projects` | read | `cnf_projects`, one row per PO line |
| `get_project` | read | `project_id` (up to 50 lines) or one `record_id` |
| `list_tasks` | read | `pm_board_tasks`. `project_id` is the board UUID |
| `search` | read | `cnf_projects`, `support_activities`, `pm_board_tasks` |
| `update_project_line` | write | Ordinary text on one CNF line |
| `add_task` | write | New board task, status `Not Started` |
| `update_task` | write | Title, description, or priority on an open task |

OAuth scope `mcp:read` is still required to open `/mcp`. Scope `mcp:write` is added when the user allows access. Without `mcp:write`, the write tools return an error and do not call the database. Existing read-only grants keep working.

Inactive accounts (`profiles.status` other than `active`) cannot finish sign-in. After sign-in, a deactivated user still gets only what RLS returns. Project reads require `is_active_user()`. Project-line updates also require a role other than `view`. Board task writes require `pm_can_edit_board` (project Owner or Editor). A workspace Member is a Commenter and cannot edit the board.

Long text on read tools is shortened to 400 characters. `cnf_entries_json` is not returned. Write results omit audit ids, `created_by`, `updated_by`, and `owner_id`.

### Editable fields

`update_project_line` accepts only these `cnf_projects` columns:

| Column | Rule |
|---|---|
| `client_name`, `fg_code`, `order_quantity`, `uom`, `prod_ver`, `business_unit` | Trimmed text, length-capped |
| `product_name` | Stored in capitals, same as the spreadsheet save |
| `remarks`, `change_description` | Trimmed text, up to 8000 characters |

`add_task` accepts `project_id`, `group_id`, `title`, and optional `description` and `priority` (`Low`, `Medium`, or `High`). The server sets `status` to `Not Started`. The group must belong to that project, and its name must not be a closed or approval step (`Done`, `Closed`, `Approved`, `Approval`, and the same kind of word).

`update_task` accepts `title`, `description`, and `priority` only when the task is already `Not Started`, `Working on it`, or `Stuck`.

A value is rejected when the whole trimmed text is `approved`, `signed`, `rejected`, `closed`, `deleted`, `cancelled`, `canceled`, `done`, or `archived`. A sentence that only mentions one of those words is allowed.

The server sets `updated_by` and, on a project line, `updated_at`. The client cannot send those. There is no `updated_at` trigger on `cnf_projects`. `pm_board_tasks` already sets `updated_at` in `pm_board_tasks_touch`.

### Excluded on purpose

Anything not in the allowlist is rejected before a write. These are the reasons, not extra tools:

| Left out | Why |
|---|---|
| `is_active` and any delete | `false` is how a project line is archived. No `DELETE`, no truncate, no task delete |
| Status columns (`cnf_status`, `final_status`, `protocol_status`, `validation_report_status`, `endorsement_report_status`, `qrmr_status`, the MO/BMR/PO statuses, `report_sub_status`, `val_interim_report_status`, task `status`) | They move approval, closure, or board state. Task status labels are per project and the old check constraint is gone, so a custom label can mean approved or closed |
| Dates and schedules (`client_approval_target_date`, `fg_month`, protocol/report/endorsement/QRMR/MO target dates, `manufacturing_start_week`, `ar_availability_date`, `packaging_schedule`, task `start_date` and `due_date`) | Saved project dates require a lessons-learned reason in the app, and that check is not a trigger. Several dates are approval targets. Task dates are written back onto linked CNF or support rows by the app |
| Identifiers (`project_id`, `record_id` as a column, `so_no`, `unique_batch`, batch/MO/PO ids and control numbers) | Keys and the linked board title. `so_no` also has a partial unique index the app checks across projects |
| `activity_type`, `project_owner`, `updateddocsver` | Activity type selects the validation path. Owner is an assignment. The docs flag is a controlled Y/N. Left out because they are not plain description |
| Validation and QA document fields (`cnf_reference`, `qrmr_ref_no`, protocol and report numbers, `val_activity`, `val_stability`, `val_batch_seq_no`, `val_strategy`, `val_strategy_remarks`, `cnf_entries_json`) | Approval deliverables, validation content, or a JSON mirror of CNF entries |
| `final_status_other` | Companion of the closure status |
| New `cnf_projects` row | The app generates ids and runs CNF link, duplicate SO, tracker, and endorsement rules. No trigger applies those rules |
| Task `group_id` on update, `owner_id`, `parent_task_id`, `sort_order` | Changing group runs the subtask group trigger and can move work into Done. Assigning an owner grants workspace membership. Nesting has its own rules |
| `baseline_finish`, `actual_finish`, `quality_blocker`, `is_launch` | Launch baseline, actual completion, and the quality gate |
| `created_by`, `created_at`, `updated_by`, `updated_at` as client input | Audit bookkeeping |
| `support_activities`, `profiles`, `pm_projects`, `pm_groups`, `pm_board_labels` | Support saves go through functions that also set status. The others hold roles, visibility, archive, launch, or label meanings |
| `audit_logs` as a tool | The client cannot read or edit the trail here. The server only inserts the change it just made |

If a field was not clearly ordinary, it is not editable.

## Secrets and settings the owner must add

Do not deploy until these are set. Do not put the service role key in any of them.

1. Cloudflare account on the **Workers Free** plan. From this folder: `npx wrangler login`.
2. KV namespace (free tier):

   ```bash
   npx wrangler kv namespace create OAUTH_KV
   ```

   Put the printed id in `wrangler.jsonc` → `kv_namespaces[0].id`. Replace the placeholder `00000000000000000000000000000000`.
3. In `wrangler.jsonc` `vars`, replace `YOUR_SUBDOMAIN` with the account subdomain from `npx wrangler whoami`. Both URLs must be the real `https://project-tracker-mcp-dev.<subdomain>.workers.dev` origin, and `MCP_RESOURCE` must end in `/mcp`. Tokens are bound to that exact resource URL.
4. Worker secrets (same DEV project as the React app's `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`):

   ```bash
   openssl rand -base64 32
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_ANON_KEY
   npx wrangler secret put TOKEN_ENCRYPTION_KEY
   ```

   `TOKEN_ENCRYPTION_KEY` is the `openssl` value (at least 32 characters). It encrypts the short-lived sign-in held between the password form and the Allow page. Supabase refresh tokens inside an OAuth grant are encrypted by `workers-oauth-provider`.

5. Deploy (owner only; this change set does not deploy):

   ```bash
   npx wrangler deploy
   ```

Local `npx wrangler dev` reads `.dev.vars` (copy from `.dev.vars.example`). OAuth clients should use the deployed `https` URL. The resource URL has to be https.

Nothing here is a GitHub Actions secret. The app's `.env.local` stays local.

## Connect a client

Server URL for every client:

```text
https://project-tracker-mcp-dev.<subdomain>.workers.dev/mcp
```

The client follows the `401` to `/.well-known/oauth-protected-resource`, registers itself (dynamic client registration or a client metadata document), and opens the sign-in page. Sign in with a Project Tracker email and password, then choose **Allow access**. The password is sent to Supabase Auth and is not stored. A token issued from the older read-only consent can still read. It cannot add or update until that user signs in again.

### ChatGPT

In ChatGPT, open Plugins (or the workspace plugin screen) and add a custom MCP server. Name it Project Tracker. Set the server URL to the `/mcp` URL above. Choose OAuth, not "no authentication". Create the plugin, install it, and finish the Project Tracker sign-in when asked.

### n8n

On an AI Agent, add an MCP Client Tool.

- Endpoint: the `/mcp` URL
- Server Transport: HTTP Streamable
- Authentication: MCP OAuth2
- Register Client Automatically (or Use Dynamic Client Registration): on
- Resource URL: leave empty

Connect the credential and sign in as a Project Tracker user. Leave Bearer and header auth empty.

### Grok Bot

Grok Bot's remote MCP support is Streamable HTTP with OAuth 2.1, PKCE, refresh tokens, dynamic client registration, and client metadata documents. Add a custom connector with this server's `/mcp` URL and OAuth. Do not paste the anon key, a service role key, or a static bearer token.

On grok.com the same URL is a custom connector: Connectors → New Connector → Custom → the `/mcp` URL → complete the Project Tracker sign-in.

## Logs

Cloudflare dashboard → Workers & Pages → `project-tracker-mcp-dev` → Observability.

Each tool call is one JSON line:

```json
{"event":"mcp_tool_call","at":"…","userId":"…","email":"…","tool":"list_projects","ok":true,"args":{"limit":20}}
```

Passwords, tokens, and API keys are redacted if they appear in an argument. Logs stay in Cloudflare. They are not written to Supabase.

## Checks

```bash
npm install
npm run lint
npm run typecheck
npm test
npm run build
```

`npm run build` bundles with Wrangler and does not deploy (`--dry-run`).

## Reuse later

The same folder shape can be copied for another app that already uses Supabase Auth and RLS. Point `SUPABASE_URL` at that project, keep the anon key, and replace the tool queries. Use a new KV namespace and a new `TOKEN_ENCRYPTION_KEY`. Do not share this Worker's secrets. This change does not touch any other repository.
