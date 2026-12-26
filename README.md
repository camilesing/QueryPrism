# QueryPrism

[English](README.md) | [简体中文](README_zh.md) | [Changelog](CHANGELOG.md)

An intelligent data-visualization chatbot — connect your databases, ask questions in natural language, and get charts generated automatically.

## Features

- 🔌 **Multi-datasource support** — connect and manage multiple data sources
- 💬 **Natural language chat** — query your data through conversation
- 📊 **Auto charting** — chart type is chosen by the LLM and rendered automatically
- 📝 **Chat history** — keeps the 20 most recent conversations
- 🔄 **Chart regeneration** — regenerate a chart with a different chart type
- 🖼️ **Dashboard embed links** — publish a dashboard into any page through an iframe URL with basic access control: optional password, expiry, revocation and a parent-origin allow-list
- 🧮 **Dashboard SQL views + filters** — write or edit the SQL behind any dashboard view yourself, and add page-level filters (enum, multi-select, date range, number range, text) that the views reference as `{{name}}`; the filters work inside embedded dashboards too
- 🎨 **AI chart styling** — restyle any chart or dashboard view in natural language (palette, data labels, radius, legend, …) or by hand from a whitelisted property panel, and save the look as a reusable workspace style
- 🧭 **Semantic layer governance** — curated table/field meanings, metric calibers and data standards in 3 scopes with approval flow, external sync and API ingestion
- 🩺 **Workspace readiness** — one call (`POST /system/readiness`) tells a new workspace why it cannot answer yet: blocking issues (no datasource, no checked table, no usable LLM model) and suggestions (no FK edges, empty semantic layer, vector search off, zero daily budget), shown as a chip on the datasource picker
- 🧪 **Semantic suggestions** — a workspace admin profiles a table's sampled rows (unique count, numeric / date / boolean ratios, null rate) and gets candidate field roles, enum domains and atomic metrics with a reason and a confidence; the field role and the aggregation can be adjusted in place before accepting; nothing is written until accepted, and acceptance goes through the normal governance path (`/set/semantic` → Auto-detect); a column with no value in the whole table is reported as `empty` (hint only — the remedy is unchecking the column, not a semantic row); the `/set/metric` page can also propose atomic metrics from the aggregates inside 👍'd answers (`POST /system/metric/propose-from-records`), accepted through the same governance path
- 🧠 **20+ LLM providers** — native LangChain integrations (OpenAI, Zhipu GLM, Claude, Grok, Gemini, DeepSeek, Kimi, Qwen/Tongyi, Ollama, Groq, Mistral, …) plus any OpenAI-compatible endpoint
- 🧪 **Semantic regression suite** — standard questions re-run after governance approvals, DB-side row counts and sums compared against baselines; join fan-out and widened calibers are flagged before users see wrong numbers, with LLM column-alias drift tolerated (`/set/regression`)
- 🛡️ **LLM character budgets & result cache** — per-user / per-agent daily LLM interaction character limits (prompt + output, not question counts), a row cap per execution, and an optional SQL result cache — agent traffic cannot blow up the bill (`/system/setting/quota`)

## Tech Stack

### Backend

- **Framework**: NestJS 11.x
- **Language**: TypeScript 5.x
- **Database**: PostgreSQL 18 + pgvector
- **ORM**: Prisma 6.x

### Frontend

- **Framework**: Vue 3.5.x
- **Language**: TypeScript 5.x
- **Build tool**: Vite 6.x
- **UI components**: Element Plus
- **Charts**: AntV G2
- **State management**: Pinia
- **Routing**: Vue Router 4.x

## Project Structure

```
QueryPrism/
├── backend/          # NestJS backend API
│   ├── prisma/       # Database schema and migrations
│   ├── src/
│   │   ├── datasource/  # Datasource management module
│   │   ├── chat/        # Chat conversation module
│   │   └── common/      # Shared modules
│   └── test/        # Test files
└── frontend/         # Vue 3 frontend app
    ├── src/
    │   ├── views/      # Page components
    │   ├── stores/     # Pinia stores
    │   ├── api/        # API clients
    │   └── utils/      # Utilities
```

## Getting Started

### Backend

Start PostgreSQL 18 + pgvector first (devcontainer recommended; running only the database is fine too):

```bash
# From the repo root: start only the database (host-machine development)
docker compose up -d db

# Or: Reopen in Container (starts app + db automatically and installs dependencies)
```

Then:

```bash
cd backend
pnpm install
pnpm run prisma:generate
pnpm run prisma:migrate
pnpm run prisma:seed   # first time: admin / admin + baseline rows
pnpm run start:dev
```

The backend runs at http://localhost:3000

### Frontend

```bash
cd frontend
npm install
npm run dev
```

The frontend runs at http://localhost:5173

### Default Login

Admin account (created by `pnpm run prisma:seed`):

| Username | Password |
| -------- | -------- |
| `admin`  | `admin`  |

> Note: `123456` is the default password (`DEFAULT_PWD`) an admin uses to reset other users' passwords in User Management — it is not admin's initial password.

## Development Commands

### Backend

```bash
cd backend

# Development mode
pnpm run start:dev

# Production build
pnpm run build

# Tests
pnpm run test
pnpm run test:e2e
pnpm run test:cov

# Lint & format
pnpm run lint
pnpm run format

# Prisma
pnpm run prisma:studio    # Open the database GUI
pnpm run prisma:generate  # Generate the Prisma Client
pnpm run prisma:migrate   # Run database migrations
```

### Frontend

```bash
cd frontend

# Development mode
npm run dev

# Production build (includes type checking via vue-tsc)
npm run build

# Preview the production build
npm run preview
```

## API Reference

Base prefix: `/api/v1`. Routes are action-style (`POST /datasource/add`, not
`PATCH /datasource/:id`). A success is `{ success: true, code: 0, msg: 'success', data }`;
errors are plain-text bodies carrying the HTTP status. Authenticated routes take the
JWT in `X-QUERYPRISM-TOKEN: Bearer <token>` (`Authorization: Bearer` also works).
The full resource list is in the [API design notes](AGENTS.md#api-design).

### Datasources (`/api/v1/datasource`)

- `GET /api/v1/datasource/list` - List the workspace's datasources
- `POST /api/v1/datasource/add` - Create a datasource
- `POST /api/v1/datasource/get/:id` - Get a single datasource
- `POST /api/v1/datasource/update` - Update a datasource (id in the body)
- `POST /api/v1/datasource/delete/:id/:name` - Delete a datasource
- `POST /api/v1/datasource/check` - Test a connection described by the submitted configuration
- `GET /api/v1/datasource/check/:id` - Test a saved datasource's connection
- `POST /api/v1/datasource/chooseTables/:id` - Choose the tables to use and sync their schemas

### Chat (`/api/v1/chat`)

- `POST /api/v1/chat/start` - Create a new chat session
- `GET /api/v1/chat/list` - List recent chat sessions (up to 20)
- `GET /api/v1/chat/:id` - Get chat session details
- `DELETE /api/v1/chat/:id` - Delete a chat session
- `POST /api/v1/chat/question` - Send a question; SQL and the chart stream back as SSE

### Chart style (`/api/v1/chart/style`)

- `POST /api/v1/chart/style/restyle` - One LLM round: `{ chart, instruction, rows? }` → `{ type, title, style }` (nothing persisted; quota-charged)
- `GET /api/v1/chart/style/schema?chart_type=line` - The whitelisted style properties of a chart type
- `GET /api/v1/chart/style/presets?chart_type=` · `POST` · `PUT` · `DELETE /:id` - The workspace's saved styles
- `POST /api/v1/chat/record/:rid/chart-style` - Restyle (`instruction`) or re-style (`style` / `type` / `title`) the chart of one chat record; the server persists it

### Dashboard embed links (`/api/v1/dashboard/embed`, `/api/v1/embed/dashboard`)

- `POST /api/v1/dashboard/embed/list` - `({ dashboard_id })` the embed links of a dashboard (workspace admins)
- `POST /api/v1/dashboard/embed` · `PUT` · `DELETE /:id` - create / update / revoke a link: `{ dashboard_id, name, password?, expires_at?, domain? }`
- `GET /api/v1/embed/dashboard/:token` - public: `{ state, name, has_password }`
- `POST /api/v1/embed/dashboard/:token/session` - public: `{ password? }` → `{ access_token, expires_at }`
- `GET /api/v1/embed/dashboard/:token/content` - the dashboard, header `X-QUERYPRISM-EMBED-TOKEN`; the iframe page is `<frontend>/#/embed/dashboard/<token>`

### Dashboard SQL views + filters (`/api/v1/dashboard`)

- `POST /api/v1/dashboard/test_sql` - `{ datasource, sql, filters?, params? }` run a read-only statement (any workspace member; `{{name}}` substituted from the dashboard's filters) → `{ fields, data, sql }`
- `POST /api/v1/dashboard/query_views` - `{ id, params?, component_ids? }` re-run a dashboard's stored view SQL with filter values (its creator) → `{ views, params }`
- `POST /api/v1/dashboard/filter_options` - `{ id, name }` an enum filter's options (static list, or its option SQL executed server-side) → `[{ label, value }]`
- `POST /api/v1/embed/dashboard/:token/query` · `POST /api/v1/embed/dashboard/:token/filter_options` - the public counterparts (embed session header; same per-link rate limit as content)
- `POST /api/v1/dashboard/load_resource` takes `{ id, params? }` and returns `filters` + `resolved_params`; `create_canvas` / `update_canvas` accept `filters` (a JSON string of the filter definitions)

### MCP Server (`/api/v1/mcp`)

QueryPrism exposes a stateless MCP server (Streamable HTTP, `POST` only) that an external agent can query with a per-integration token. To connect a client:

1. As a workspace admin, open `/#/app-integration/mcp`, create an integration and copy its token (`qp_<accessKey>.<secret>`). The same capability is available at `/api/v1/system/mcp-integration`.
2. Add an MCP server to the client with URL `<origin>/api/v1/mcp` and header `Authorization: Bearer <token>`.
3. Call `list_datasources` → `list_tables` / `describe_table` → `ask_question`. When `ask_question` answers `needs_clarification: true`, re-call it with `clarify_record_id` + `clarify_round` and one of `clarify_table_ids` / `clarify_text` / `clarify_skip`.
4. Optional: `return_img: true` adds a PNG image block for bar/column/line/pie charts (needs `g2-ssr` on port 3001; omitted when unreachable).

Tool schemas, the two-phase flow and every error message are documented in [`mcp-connector/SKILL.md`](mcp-connector/SKILL.md); machine-readable copies live in [`mcp-connector/mcp.json`](mcp-connector/mcp.json) and [`mcp-connector/connector.json`](mcp-connector/connector.json). Requests run as the admin who created the integration, and MCP-origin chats skip row-permission filters by design — treat the token as an admin credential.

## Data Model

- **Datasource**: datasource connection configuration
- **Table**: table schema metadata
- **Field**: field definitions
- **Chat / ChatRecord**: chat sessions and message records
- **Vector index**: `vec_*` tables in the `vector_store` schema (pgvector + HNSW, maintained by the application)

## Environment Configuration

### Backend (`.env`)

```env
# Local host-machine development; overridden to the db host by compose inside devcontainer
DATABASE_URL="postgresql://queryprism:queryprism@localhost:5432/queryprism"
FRONTEND_URL="http://localhost:5173"
PORT=3000
# Behind a reverse proxy: a hop count ("1") or a comma list of trusted proxies, so
# req.ip (audit IP) is the client the proxy reported. Leave empty when reached
# directly — X-Forwarded-For is then never trusted.
TRUST_PROXY=""
```

In production, `DATABASE_URL` is injected by the deployment platform. Before starting:

```bash
cd backend
pnpm run prisma:deploy
NODE_ENV=production pnpm run prisma:seed   # first time only
pnpm run build                            # dist/ must exist before start
node dist/src/main
```

Run the server with `NODE_ENV=production`: it then refuses to start unless `JWT_SECRET`, `AES_KEY` and `EMBEDDED_SIGN_SECRET` are set to private values — the development defaults in `backend/.env.example` are public.

### Frontend (`.env`)

```env
VITE_API_BASE_URL=http://localhost:3000/api/v1
```

Production builds use `./api/v1` (see `frontend/.env.production`).

## How It Works

- **Datasource management**: connect databases and sync table schemas automatically
- **LLM-powered SQL generation**: NL2SQL pipeline built on LangChain with SSE streaming (not rule-based)
- 🕔 **Time-aware SQL** — every SQL request carries the current date, weekday and time zone in the prompt (`llm.timezone`, an IANA zone; empty = the server's zone) and asks the model to turn relative time (「上个月」, `last 7 days`, YTD) into explicit date literals
- **SQL trial-and-error retry**: when the LLM's SQL is rejected — no SQL returned, safety check, row-permission merge or an execution error — the error is fed back and the SQL is regenerated, up to `retry.max_rounds` rounds per question (default 4; 0 disables). Every round is a full LLM call charged to the character budget; the chat shows one notice per round and the execution details keep one log row per round, rejected rounds included and tagged with the registered gate that rejected them (the `sql-retry` frame carries the same `gate_id`). Before a SQL runs it is also checked against the intent the model declared (row cap, time range, time grain) and against the row cap the question names (「前 N」, `top N`, 「N 行」); a contradiction regenerates the SQL — each check has its own `intent.*` parameter, and `top_n`, `time_range` and `time_grain` are on by default. Errors the LLM cannot fix (database unreachable, login refused, out of connections) fail immediately instead of retrying; non-streaming MCP callers wait for the retried answer. A query that succeeds with zero rows is not an error and never retries. The row-permission merge is verified after the fact: every configured filter fragment must still be present as an AND condition in the merged SQL (re-parsed per datasource dialect); a merge that drops, OR-wraps or dead-paths a fragment is rejected and retried — an unusable merge can cost an extra LLM round, but unfiltered SQL is never executed. Column permissions are enforced in the same pipeline: every generated SQL is re-parsed per dialect and checked against the user's column rules (`DsPermission` type `column`, per-field `enable` whitelist) — `SELECT *` over a table that denies any column, a denied column, or an unparseable SQL is rejected and retried, and admins bypass the gate entirely
- **Result truncation awareness**: when an execution hits its row cap (`quota.max_rows`), the stored result is marked `truncated` with the effective limit, the chat stream emits a notice, and the answer shows a banner so incomplete data is never mistaken for the full result
- **Filter value domain check (opt-in)**: with `domain_check.enabled` on, an `=` / `IN` filter value on a dimension field whose semantic layer caches a complete value list is checked against that list before execution — an unknown value rejects the SQL and the closest candidates are fed back to the LLM (one deterministic check, no extra LLM call)
- **Join fan-out check (opt-in)**: with `fanout_check.enabled` on, an aggregate SQL whose JOIN pairs two columns that both hold duplicate values — judged from primary keys, the relation graph's key side and table samples — is rejected before execution with the fix fed back to the LLM (a fan-out join inflates every SUM / COUNT); deterministic, fails open when a side cannot be judged
- **Filter value clarify**: when the filter value domain check rejects the SQL twice, the question pauses and offers the closest values to pick (stable option ids, the same round token and single-writer resume as the table clarify); the pick is confirmed to the LLM as a filter condition and shown on the record
- **Answer feedback**: 👍 / 👎 on every answer with an optional note on a down vote — one verdict per user per answer (a re-submit replaces it, clicking again withdraws it), workspace-scoped, the raw material for the knowledge-gap triage
- **Answer consistency check**: `/analysis` and `/predict` prose are checked against the result rows — the headline figure (万/亿/千/百 and K/M/B units, thousands separators, dates excluded) must match a cell or an untruncated column total within 0.1%, and a refusal although rows exist is flagged; the report is persisted, shown as a 「trust the table」 banner and tagged on the execution-details step (`analysis.rewrite_once`, off by default, rewrites a flagged analysis once)
- **Automatic chart selection**: the LLM picks the chart type (`generate_chart`); the frontend renders it with AntV G2
- **Table recall**: keyword-fused hybrid ranking (LLM keyword extraction → semantic-alias expansion → α·vector + (1-α)·keyword); explicitly mentioned tables are always retained, with fallback to all checked tables. Keyword extraction always runs (not configurable); the recall width is `embedding.table_top_k` (default 3); the extracted keywords are also the only match source for metric calibers, naming rules and semantic prompt annotations
- **Ask-to-narrow (clarify)**: when a question is ambiguous across `clarify.table_threshold`+ candidate tables (default 3) and names none of them, the pipeline pauses and asks the user to pick tables / add a supplement / skip before generating SQL (`POST /chat/record/:rid/clarify` resumes the same record; MCP `ask_question` returns `needs_clarification` for a two-phase flow). Candidates show the effective table semantic (falling back to the table comment); a `need_clarify` pause lists recalled-but-omitted tables to the LLM, whose exact named tables come back as `suggested_table_ids` and are preselected in the card (advisory — `max_select` is still enforced on resume). Each pause increments `ChatRecord.clarifyRound`; `clarify.max_rounds` (default 1) caps pauses per record — above 1 the gate/`need_clarify` can ask again while budget remains and supplement texts accumulate across rounds (table picks are per-round). Each pause's round is echoed to the client (SSE `clarify` frame `data.round`, persisted clarify JSON `round`, MCP `needs_clarification` `round`) and sent back on resume (`round` / `clarify_round`); the server claims the record with one conditional `updateMany` (`clarifyStatus='pending'` + `clarifyRound=round`) before streaming, so a double-click, a retry, or a stale round matches 0 rows and gets a 400 without re-running the pipeline (omitting `round` — legacy clients — still yields a single-writer claim, just not round-pinned)
- **Business semantics (M2)**: curated table/field meanings in three scope layers (personal > workspace > global, cross-layer changes go through an approval queue, every save is versioned) — covered questions stuff only `semantic.max_tables` (default 3; narrowing engages only when more candidates than the cap were recalled — raise `embedding.table_top_k` above the cap or lower the cap to make it bite) into the SQL prompt and the LLM may ask for more via `need_clarify`. Effective semantics are resolved for every stuffed schema (table meaning, field notes, cached enums), not just the narrowed set, and reach the prompt only where an extracted keyword equals the table/field name or one of its aliases — an unnamed table keeps its raw database comment. Ingestion: admin UI (`/set/semantic`), Excel import/export, API-key-authenticated `POST /meta/semantic/import`, and Apache Ossie semantic-model YAML (`format: 'ossie'` or auto-detected on both `/meta/*/import` routes; the UI's "Import Ossie YAML" button takes `.yaml` files) — tables and described columns become semantics, `AGG(table.col)` measures become atomic metrics, anything else fails per row. Import rows accept `scope` (default workspace) and `enabled`; each row is written directly only with layer authority (personal: own rows, workspace: workspace admin, global: system admin), unauthorized rows fail per row, and exports include `scope` and `aliases`. Table/field `aliases` are synonyms used by table recall and by this exact-keyword gate (the aliases themselves are never injected into the parser prompt)
- **Join topology (M3)**: the relation editor's graph (`Datasource.tableRelation`, stored as raw X6 cells) is normalized into FK edges at read time — cell/port ids resolve through the synced Table/Field rows, falling back to canvas labels. FK lines in the SQL prompt cover only the stuffed tables' checked fields, and bridge tables connecting recalled tables within `join.bridge_max_hops` (default 2) are stuffed automatically (and offered as clarify options) so multi-table questions carry their real join path. Every save also appends an immutable version snapshot (`POST /table_relation/versions/:dsId`) for review; runtime keeps reading the latest graph. Workspace admins can diff any saved version against the current graph (`POST /table_relation/compare/:dsId`) and restore one (`POST /table_relation/restore/:dsId/:version`) — restore appends a new version instead of rewriting history and is audited. The editor's **Suggest relations** action (`POST /table_relation/suggest/:dsId`) probes value containment between candidate foreign-key and key columns (name affinity + one `COUNT`/`EXISTS` probe per pair, no LLM, capped by `relation.suggest_max_probes` / 60 s) and lists the confirmed FK → PK pairs with confidence and competing keys; a pick is added to the canvas as an ordinary edge and saved the same way. Pure-FK junction tables (`order_items`, `enrollments` — every checked column a foreign key, ≥ 2 of them; a node's `data.junction` forces the verdict) are kept out of the recall ranking and the clarify candidate pool unless the question names them — the join-bridge lookup still stuffs them when a join needs one — and the M-Schema labels their header `# 桥表（连接 A、B）`. Prefix copies of one schema (`OLD_ROOMS` / `NEW_ROOMS`, `V1_` …) are recognised as table families — same base name, matching columns, mirrored FK edges as evidence — and a stuffed table whose twin was not stuffed is labelled `# 同构副本：OLD_ROOMS（未加载）` so the model knows the other copy exists
- **Dimension enums (M3)**: one-click enum collection for `role=dimension` fields — bounded DISTINCT sampling (`semantic.enum_scan_rows`, default 10000) with a low-cardinality check (`semantic.enum_max_values`, default 50) backfills the versioned `enumValues` cache; per-datasource rate limit `semantic.enum_cooldown` (default 60s). Curated `value|label` labels survive re-collection for still-sampled values, and the SQL prompt renders them as `value(label)`. Admin button on the field-semantics page, `POST /system/semantic/collect_enum/:datasource_id`
- **Metric system (M4)**: atomic metrics (aggregation over a bound field), modifiers (statistical-scope filters), time periods, derived metrics and composite metrics (arithmetic over derived/composite codes) — the same three-layer scope, approval queue and version history as M2. When an extracted keyword equals a metric's name or one of its aliases exactly, its full caliber is injected into the generate_sql prompt and its tables are force-stuffed into the schema (`metric.enabled`, cap `metric.max_definitions`, default 5). Ingestion: admin UI (`/set/metric`), six-sheet Excel import/export, API-key-authenticated `POST /meta/metric/import` + `POST /meta/standard/import`; rows accept `scope` (default workspace) + `enabled` under the same per-layer authority rules, and exports include `scope`. Matching is exact keyword equality — no substring matching and no vectors (the metric vector index was removed); derived/composite metrics need their own name as the keyword, never just their atomic's or their operands'. Composite metrics are the simple arithmetic version; deeper composition is a future extension
- **Data standards (M4)**: units-of-measure dictionary (advisory — feeds management/autocomplete) and a naming dictionary (business words/word roots → standard translations) on the same governance stack; naming entries whose term/alias equals an extracted keyword or a name/comment of a stuffed table inject `<naming_rules>` into the SQL prompt (`naming.enabled`)
- **External metadata sync (M5)**: workspace admins configure HTTP-API or MCP pull sources at `/set/metadata-sync`; each source fetches the same row format as `/meta/*` and imports it into the workspace layer on a 5-field cron or on demand (rows may carry `scope`; the run-as identity needs direct authority for the target layer). Credentials are AES-encrypted and never returned; every run records applied/failed counts and row-level failures. Triggers for the same source are serialized through an in-process FIFO queue, so a second trigger waits instead of running twice. The scheduler is single-instance by design (documented limitation)
- **Vector search**: PostgreSQL pgvector with cosine distance and HNSW indexes; degrades to keyword-only search if the extension is unavailable
- **Chat history**: the 20 most recent conversations are retained
- **Data storage**: query results and chart configs are stored as JSON

## Development Notes

- Run `prisma:generate` after changing the Prisma schema
- **Ports**: backend 3000, frontend 5173
- **CORS**: make sure `FRONTEND_URL` in `.env` is correct

## License

This project is licensed under the GNU Affero General Public License v3.0 — see the [LICENSE](LICENSE) file for the full text.
