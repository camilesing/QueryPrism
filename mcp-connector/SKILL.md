---
name: queryprism-mcp
description: Use when an MCP client needs to query a QueryPrism workspace — list its datasources, tables and models, ask natural-language questions (including the two-phase needs_clarification flow), read truncated results and request chart images.
---

# QueryPrism MCP connector

Everything below describes the server as implemented in `backend/src/mcp/`.

## Endpoint and authentication

- **URL**: `<origin>/api/v1/mcp` — `POST` only. Streamable HTTP, stateless: every
  request is one JSON-RPC 2.0 message (`initialize`, `tools/list`, `tools/call`).
  No session id is issued and `GET` / `DELETE` are not served, so do not open an
  SSE stream or reuse a session header.
- **Header**: `Authorization: Bearer <token>`. The token has the form
  `qp_<32-hex accessKey>.<64-hex secret>` and belongs to one MCP integration of one
  workspace. A workspace admin creates it on `/#/app-integration/mcp`, or through
  `POST /api/v1/system/mcp-integration`; `PATCH /api/v1/system/mcp-integration/secret/:id`
  rotates it.
- **HTTP 401** carries `WWW-Authenticate: Bearer realm="queryprism-mcp"` and a JSON-RPC body
  with code `-32001`. Messages: `Missing MCP bearer token`, `Invalid MCP token`
  (bad format, unknown key, disabled integration, wrong secret), or the workspace
  of the integration is unavailable (archived).
- **HTTP 400** code `-32700` `Parse error` when the body is not JSON; **HTTP 500** code
  `-32603` `Internal error` for an unexpected failure.
- **Identity**: the integration runs as the admin who created it. Chats started here are
  MCP-origin, and row-permission filters are not applied to that origin by design.
  Treat the token as an admin credential.

## Tools

| Tool | Input | Returns |
| --- | --- | --- |
| `list_datasources` | `{}` | `{ datasources: [{ id, name, description, type, status, table_count }] }` |
| `list_tables` | `{ datasource_id }` | `{ datasource_id, tables: [{ id, table_name, table_comment, checked }] }` |
| `describe_table` | `{ datasource_id, table_name }` | `{ datasource_id, table, fields: [{ field_name, field_type, field_comment, is_primary_key, checked }] }` |
| `list_models` | `{}` | `{ models: [{ id, name, base_model, supplier, weight }] }` |
| `start_chat` | `{ datasource_id?, title? }` | `{ chat_id }` |
| `ask_question` | see below | answer, or a clarification request |

Every tool returns `content: [{ type: "text", text }]` where `text` is a JSON string
that you must parse yourself. There are no resources or prompts.

## Asking a question

1. `list_datasources` — pick the `id`.
2. Optional: `list_tables` / `describe_table` to see table names and comments.
3. Call `ask_question`:

```json
{ "question": "上个月销售额最高的 10 个客户", "datasource_id": 1, "return_img": true }
```

Inputs (all optional, but `question` is required unless `clarify_record_id` is set):

- `question` — the natural-language question. The reply language follows the question
  text; `lang` is only a fallback for scripts the detector does not recognize (ja, ko, …).
- `datasource_id` — used when the call has to create a new chat.
- `chat_id` — reuse a chat from `start_chat` or a previous answer to keep context.
  It must belong to this workspace (`Chat ID is not exist` /
  `The chat does not belong to this MCP workspace` otherwise).
- `model_id` — a model from `list_models`, or the workspace default model's id. Any other
  id falls back to the default and the result says so (`ignored_model_id` + `note`).
- `return_img` — see "Chart images".

Result:

```json
{
  "record_id": 42,
  "sql": "SELECT ...",
  "brief": "…",
  "data": { "columns": ["customer", "amount"], "rows": [["A", 12500.5]], "truncated": false },
  "chart_type": "column",
  "chart_config": { "...": "chart configuration object" }
}
```

- `data.rows` are row arrays aligned by position with `data.columns`.
- `data.truncated: true` means the rows were capped by the workspace's `quota.max_rows`
  setting. Do not sum or rank on a truncated result.
- `chart_type` is `null` when no chart was produced; `chart_config` is `null` when the
  model returned none.

### Two-phase clarification (`needs_clarification`)

When the question is ambiguous across several tables, there is no SQL yet. The tool returns:

```json
{
  "needs_clarification": true,
  "record_id": 77,
  "round": 1,
  "question": "…",
  "candidates": [{ "table_id": 3, "table_name": "orders", "comment": "…", "meaning": "…" }],
  "max_select": 3,
  "reason": "present only when the model asked for missing schema",
  "suggested_table_ids": [3, 5],
  "hint": "Re-call ask_question with clarify_record_id + clarify_round …"
}
```

Re-call `ask_question` with:

- `clarify_record_id` = `record_id` and `clarify_round` = `round` (both from that result);
- exactly one answer: `clarify_table_ids` (ids from `candidates`, at most `max_select`),
  or `clarify_text` (a free-text supplement), or `clarify_skip: true`.

`clarify_round` pins the answer to that pause: a retry or an answer to an older round
fails with `Record #<id> is not waiting for a clarification answer` instead of silently
answering a newer question. The same record resumes, so `record_id` does not change.
`suggested_table_ids` is advisory — `max_select` is enforced on resume.

**Values pause.** When the filter value domain check rejects the generated SQL
(the SQL filtered a field with a value that does not exist), the pause asks which VALUE
the user meant instead of which table: the result carries `"kind": "values"`, no
`candidates`, and `"options": [{ "id": "…", "table": "orders", "column": "status",
"value": "paid" }, …]` — the closest existing values. Re-call with `clarify_values` = the
picked option ids (from `options`) plus `clarify_record_id` / `clarify_round` as above; the
server confirms only ids that pause offered, as filter conditions for the regenerated SQL
(a body whose ids are all unknown is refused like an empty answer — the record stays pending).
`clarify_skip: true` resumes without a confirmed value.

## Chart images (`return_img`)

With `return_img: true`, the result gets a second content block
`{ "type": "image", "data": "<base64>", "mimeType": "image/png" }` when `chart_type` is
set, is not `table`, and there are rows. Rendering is optional: when the chart renderer
(`G2_SSR_HOST`) is not configured or unreachable, the image block is simply absent and
the call still succeeds.

## Errors returned as tool results

Tool-level failures come back as `{ "isError": true, "content": [{ "type": "text", "text": "<message>" }] }`.
Messages are localized (the MCP identity's language is zh-CN); English variants exist, so
match on structure, not on exact wording.

| Situation | Message (en) |
| --- | --- |
| No `question` and no `clarify_record_id` | `question is required unless clarify_record_id is set` |
| Unknown `chat_id` | `Chat ID is not exist` |
| `chat_id` of another workspace | `The chat does not belong to this MCP workspace` |
| `table_name` not found | `Table <name> not found` |
| Stale round / record not waiting | `Record #<id> is not waiting for a clarification answer` |
| Record or chat missing | `Record #<id> not found` / `Chat #<id> not found` |
| Empty clarify answer | `Pick candidate tables, add a supplement, or skip` |
| Too many tables picked | `Pick at most <max> tables` |
| Picked table not a candidate | `Selected tables are not in the clarify candidates` |
| Tables cannot answer the question | `The selected tables cannot answer this question; adjust the selection and retry` |
| Daily character budget spent | `Daily LLM interaction character budget (<limit>) exhausted — try again tomorrow or ask an admin to raise it` |

## Quota and retries

- Each `ask_question` is charged to the integration's own daily character budget
  (subject `mcp_integration`); a budget row for the integration wins over the
  `default` row, and no row means unlimited. When the budget is spent, the call
  fails with the budget message above.
- A rejected SQL is regenerated inside the same call, up to the workspace's
  `retry.max_rounds` (default 4). The intermediate retries are not streamed to MCP
  clients — the call simply takes longer (up to `1 + retry.max_rounds` model rounds).
  Errors the model cannot fix (database unreachable, login refused, out of
  connections) fail immediately.
- The question pipeline is the same one the web chat uses: safety checks, column
  permissions and the row-permission merge all apply.

## Not provided

- No analysis (`/analysis`), prediction or recommended-questions tools.
- No tool reads a record later; `ask_question` returns the rows itself.
- No streaming: reasoning tokens are not exposed.
