# QueryPrism - Agent Instructions

QueryPrism is an intelligent data-visualization chatbot: connect databases, ask questions in natural language, and get LLM-generated SQL + charts. It is multi-workspace (tenant-scoped) and also ships dashboards, embedded assistants, and an MCP server.

Monorepo with independent projects — no monorepo workspace. Use **pnpm for `backend/`**, **npm for `frontend/` and `backend/g2-ssr/`**; install dependencies separately per project. (`backend/pnpm-workspace.yaml` only allow-lists pnpm postinstall builds, not packages.)

## Project Structure

- `backend/` — NestJS API (port 3000, prefix `/api/v1`)
- `frontend/` — Vue 3 SPA (port 5173, hash router)
- `backend/g2-ssr/` — standalone G2 chart→PNG microservice (port 3001), NOT part of the Nest build
- `backend/prisma/` — schema + migrations; `backend/docs/postgres.md` — PostgreSQL/pgvector details
- `docs/` — one-off rename/upgrade notes and review plans
- `mcp-connector/` — MCP client connector pack: `mcp.json` (service + tool manifest), `connector.json` (connector metadata), `SKILL.md` (agent-facing guide: tools, two-phase clarify, errors, quota/retries). Keep it in step with `backend/src/mcp/`

## Backend

**Stack:** NestJS 11.x, TypeScript 5.7, Prisma 6.19, PostgreSQL 18 + pgvector, LangChain.js

**Setup:**
```bash
# From the repo root — start PostgreSQL 18 + pgvector
docker compose up -d db        # or: Reopen in Container (devcontainer)

cd backend
pnpm install
pnpm run prisma:generate
pnpm run prisma:migrate
pnpm run prisma:seed           # admin user / baseline rows
```

**Commands:**
- Dev: `pnpm run start:dev`
- Build: `pnpm run build`
- Test: `pnpm run test` (unit, no DB)
- E2E: `pnpm run test:e2e` (requires the compose DB; resets `<db>_test`)
- Coverage: `pnpm run test:cov`
- Eval: `pnpm run eval` — deterministic pure-function suites (table recall ordering, SQL feedback rendering, analysis number check, column-permission verify, keyword expansion) diffed against `backend/src/eval/baseline.json`; `pnpm run eval:update` re-records after reviewing a drift
- Lint: `pnpm run lint` (ESLint + Prettier, auto-fixes, `--max-warnings 0`)
- Format: `pnpm run format`
- Prisma Studio / deploy: `pnpm run prisma:studio` / `pnpm run prisma:deploy`
- Embedded-sign helper: `pnpm run sign:embedded`

**Verification gate:** `pnpm run build && pnpm run lint && pnpm run test && pnpm run test:e2e` (the "four gates"). `backend/g2-ssr` is excluded — it has its own `npm run build` / `npm test`.

**Important:**
- `DATABASE_URL` must be a PostgreSQL URL — startup fails fast otherwise (see `backend/.env.example`). With `NODE_ENV=production` startup also fails fast unless `JWT_SECRET`, `AES_KEY` and `EMBEDDED_SIGN_SECRET` are private values (the development defaults are public)
- `pnpm run prisma:seed` creates workspace `default` + dev admin `admin` / `admin` (also the e2e fixture)
- Prisma CLI loads `.env` via `backend/prisma.config.ts`; schema is `backend/prisma/schema.prisma`
- Vector index: derived tables in the unmanaged `vector_store` schema (pgvector/HNSW), managed by `VectorService`; Prisma `embedding Json` columns are the source of truth and the index is rebuildable
- Excel datasources import into the unmanaged `excel_store` schema (created lazily)
- API prefix is `/api/v1` (`main.ts`); CORS is dynamic — `FRONTEND_URL` + each Assistant's `domain`, fail-closed for unknown origins
- No global auth guard: controllers opt in with `@UseGuards(JwtAuthGuard)`. `AdminGuard` (uid 1) and `WsAdminGuard` (workspace admin) must run AFTER it
- Auth is JWT via `X-QUERYPRISM-TOKEN: Bearer <jwt>` (Authorization fallback). The user is attached to `req.user` and AsyncLocalStorage; use `@CurrentUser()` or `RequestContext.getUser()`
- Workspace isolation: business rows carry `oid` (workspace id). Every tenant-data query MUST filter by the current user's `oid` (see `DatasourceService.currentOid()`); system admin is uid 1
- Response protocol: success `{ success: true, code: 0, msg: 'success', data }`; errors are plain-text bodies with the HTTP status (the frontend displays `.toString()`)
- i18n: user-facing strings go through `tr('module.key')` (`common/i18n/translate.ts`); add keys to BOTH `src/i18n/en/*.json` and `src/i18n/zh-CN/*.json`. Language = user profile → `Accept-Language`
- DTO validation is global (`I18nValidationPipe`, `whitelist` + `transform`); declare `class-validator` DTOs instead of trusting raw bodies

## Frontend

**Stack:** Vue 3.5, TypeScript 5.7, Vite 6, Element Plus (`element-plus-secondary` fork), AntV G2, Pinia, Vue Router 4

**Setup:**
```bash
cd frontend
npm install
```

**Commands:**
- Dev: `npm run dev` (runs `vue-tsc -b` first, so type errors block startup)
- Build/typecheck: `npm run build` (`vue-tsc -b` + Vite)
- Preview: `npm run preview`
- Lint: `npm run lint` (ESLint, auto-fixes)
- i18n check: `npm run check:i18n` (en/zh-CN key + interpolation-placeholder parity; run after adding strings)

**Important:**
- Path alias `@` → `src/`; strict TS with `noUnusedLocals` / `noUnusedParameters`
- UI: Element Plus auto-import via `unplugin-vue-components-secondary` + `ElementPlusResolver`; explicit runtime imports may need their CSS (`main.ts` imports `el-menu.css`)
- Charts: Use AntV G2 for all visualizations
- State: Pinia stores in `src/stores/`; API clients in `src/api/`
- API base URL: `VITE_API_BASE_URL` in `.env.development` (`http://localhost:3000/api/v1`) / `.env.production` (`./api/v1`)
- `src/utils/request.ts` unwraps `{ code: 0, data }` to `data` and shows errors globally. Auth headers are custom: `X-QUERYPRISM-TOKEN`, plus `X-QUERYPRISM-ASSISTANT-*` for embedded/assistant flows
- Router uses `createWebHashHistory` — URLs look like `/#/chat/index`
- i18n: `src/i18n/en.json` + `zh-CN.json` (vue-i18n, locale persisted in `user.language`); keep keys aligned
- Build targets Chrome 81 with `@vitejs/plugin-legacy` — avoid browser APIs newer than that

## Testing

**Backend:**
- Unit tests: colocated `src/**/*.spec.ts`, Jest + ts-jest, no database
- E2E: `backend/test/*.e2e-spec.ts`, Jest config `test/jest-e2e.json` (`maxWorkers: 1`)
- E2E global setup derives `<DATABASE_URL database>_test`, refuses to run if the derived name does not end in `_test`, drops `vector_store` / `excel_store`, then runs `prisma migrate reset`
- Audit writes are fire-and-forget; use `test/helpers/wait-for.ts` instead of fixed sleeps
- Config: `backend/jest.config.js` (rootDir `src`), `backend/test/jest-e2e.json`

**Frontend:** No test framework configured. Typecheck with `npm run build` (or `npx vue-tsc -b`).

**g2-ssr:** `cd backend/g2-ssr && npm test` (vitest; render tests skip if native canvas libs are missing).

**Evidence:** report what actually ran — do not claim build/lint/test passed unless the command was executed. Confirm a focused run really matched the intended tests (a filter that matches nothing proves nothing). A regression test should fail without the fix; one that passes either way only pins current behavior.

## Code Quality

- Backend: type-checked ESLint + Prettier; `pnpm run lint` auto-fixes and fails on warnings; `pnpm run format`
- Frontend: `npm run lint` (ESLint flat config + Prettier, auto-fixes)
- Prettier: backend `singleQuote` + `trailingComma: all`; frontend `singleQuote`, no semicolons, `printWidth: 100`, `trailingComma: es5`
- Architecture ratchets (both `eslint.config.ts`): `max-lines` caps every source file (backend src 900 / spec+test 2500, frontend ts 900 / vue 1600) and files already past a cap are pinned at their current line count — growing a pinned file fails lint, so lower its baseline in the same change that shrinks it; reviewed growth may raise a baseline — record the reason in the commit message. `no-restricted-imports` enforces layering: backend `llm→chat` and `common→business` are banned (datasource→chat `sql-safety.service` is a known exception); frontend `api|stores→views|components` and `utils→views` are banned (utils→stores stays allowed for `request.ts`)
- Strict TypeScript enabled in both projects

## Development Workflow

1. Start PostgreSQL: `docker compose up -d db` (or Reopen in Container)
2. Start backend: `cd backend && pnpm run start:dev`
3. Start frontend: `cd frontend && npm run dev`
4. Backend: http://localhost:3000/api/v1 — frontend: http://localhost:5173
5. Optional (MCP chart images): `cd backend/g2-ssr && npm run dev` on port 3001

## API Design

RESTful, prefix `/api/v1`:
- `/login`, `/user`, `/system/workspace` — auth, profile, workspace/member admin
- `/datasource`, `/table_relation` — CRUD, test connection, sync/choose tables, Excel import, relationships, relation version history
- `/chat` — sessions (limited to 20 recent) + `POST /chat/question` SSE (the `/regenerate`, `/analysis` and `/predict` quick commands arrive on the same route)
- `/dashboard` — dashboard builder CRUD
- `/system/{custom_prompt,aimodel,parameter,appearance,audit,apikey,embedded,assistant,mcp-integration}` — RAG context + admin surfaces
- `/recommended_problem`, `/ds_permission`, `/sys_variable` — recommended questions, row permissions, system variables
- `/assistant` — public embedded-assistant entry by appId
- `/mcp` — stateless Streamable HTTP MCP server (per-integration Bearer tokens)
- `/system/metadata-sync` — external metadata pull sources (HTTP API / MCP), manual run + run history, cron-scheduled
- `/system/regression` — semantic regression suite (standard-question cases, runs, baseline diffs, promote)
- `/system/quota` — per-subject daily LLM character budgets (prompt + output chars) + today usage
- `POST /meta/regression/run` — API-key regression trigger for external CI/tooling

## Key Implementation Notes

- Data source connection management in `backend/src/datasource/` (MySQL/PostgreSQL/SQLite/Excel connectors under `db-connector/`)
- SQL generation: LLM-driven NL2SQL pipeline (LangChain, SSE streaming) in `backend/src/chat/chat.service.ts` + `backend/src/llm/` — NOT rule-based
- Prompt injection fencing: untrusted text (schema comments, result rows, execution errors) enters prompts wrapped by `llm/prompt-fence.ts` (`fenceUntrusted` — `<schema>`/`<query_result>`/`<sample_data>`/`<sql_feedback>` tags, same-name closing tags escaped, idempotent); the `system` template states tagged text is DATA, never instructions. Advisory hardening only — not a guaranteed defense
- Chat streaming: raw `@Res()` + `SseWriter` (`chat/sse-writer.ts`); `TransformInterceptor` skips wrapping once headers are sent. Keep streaming endpoints out of the JSON envelope
- Chart analysis: Chart type picked by the LLM (`generate_chart`), rendered with AntV G2 on the frontend; `/analysis` output is screened by `chat/analysis-number-check.ts` — numbers the analysis cites that never appear in the result rows emit an advisory `info` frame (`msgs.analysisNumbersFlagged`, zh/en) without altering the persisted analysis (pure-function check: integer/decimal tokens ±tiny tolerance vs all row cells)
- SQL retry loop: `runCore` wraps generate_sql → safety → row-permission merge → execute in ONE loop (policy in `ChatService.onSqlRejected`, `chat/chat.service.ts`). A rejected attempt — unusable generate_sql result, safety violation, failed or unsafe row-permission merge, or `execSql` error — is recorded and the round re-runs with EVERY rejected attempt so far rendered into the `generate_sql` prompt (`{sql_feedback}`, `llm/sql-feedback.ts`; the schema/sample context is built once and reused), up to `retry.max_rounds` regenerations per `runCore` call (in-memory budget — a regenerate or a clarify resume starts fresh). An optional intent cross-check (parameter `intent_check.enabled`, default OFF — one extra LLM call per round when on) runs for EVERY user right after the safety gate on the RAW generated SQL: `GeneratorService.generateIntentCheck` asks the LLM to judge pass/fail against the question text (`intent_check_system`/`intent_check` templates); a fail verdict (stage `intent`, non-empty LLM reason preferred over `msgs.intentCheckFailed`) rejects and retries the original SQL, while an unusable verdict (parse failure without a real boolean `pass`, or a provider throw) FAILS OPEN. Gates are registered in `chat/pipeline-gates.ts` — their ids double as the SSE `sql-retry` stage values, with compile-time lockstep against `SqlRetryStage`. `isNonRetryableSqlError` (`datasource/sql-exec-error.ts`) fails an execution error the LLM cannot fix (unreachable database, refused login, unknown database, out of connections, operator shutdown, or an `HttpException` thrown by the `execSql` funnel itself) without spending rounds; statement timeout (`57014`) stays retryable and unknown errors default to retry. Each round is its own ChatLog row (`GENERATE_SQL_RETRY`; `GENERATE_SQL_WITH_PERMISSIONS` once the filter merged, rejected or threw on SQL) and its own quota charge; a rejected round keeps its reasoning, prompt snapshot and token usage on its row (`triggerLogError`'s `detail` payload), so failed attempts show in the execution details like successful ones and count toward the record's token total; the stream emits a `sql-retry` frame per round (`{round, max_rounds, stage, error, msg}`, server-localized) and re-emits `sql` (clients replace it; `collectPipeline` ignores the unknown frame). A rejection after the budget fails with `已重试 N 轮仍失败：<stage message>` (the plain stage message when `retry.max_rounds = 0`). Row-permission merge results fail CLOSED (`chat.service.ts`): an unparseable merge output (`parseFilterResult` → null) or a result whose `success` is not the literal boolean true (missing/non-boolean used to default to true and execute the unfiltered SQL — fixed) or whose SQL is empty goes through `onSqlRejected` (stage `filter`, retrying the pre-merge SQL) instead of falling through to the unfiltered SQL. After the merged SQL passes the re-safety check, `verifyFilterFragments` (`chat/filter-fragment-verify.ts`) re-parses it with node-sql-parser under the datasource dialect and requires every `{table, filter}` fragment from `getRowFilters` to survive as AND leaves in a scope that references the table (outer WHERE / subquery / derived table / CTE WHERE) — deleted, OR-wrapped, commented-out or dead-path fragments reject the round (stage `filter`), unknown AST shapes fail closed. Column permissions run the same fail-closed gate just BEFORE the row-permission merge (`RowPermissionService.getColumnPermissions` + `verifyColumnPermissions`, stage `column`): every generated SQL is re-parsed per dialect and every `column_ref`/`*` is checked against the user's `DsPermission` type-`column` per-field `enable` whitelist (admins and uid 1 bypass; `SELECT *` over a table that denies anything is rejected; unqualified references match the union of all denies — a shared column name across two tables can cost one extra LLM round). Known limitation: a legitimate but unusually rewritten merge can be false-rejected; each false rejection costs one extra LLM round. NOT rejections: `need_clarify`, an LLM call that itself throws. Known limitations: every round is a full LLM call; a slow query that times out is re-run once per round; the frontend notice is in memory only (gone after a reload — the trail then lives in the execution details); the error classification is heuristic; non-streaming callers (the MCP transport) get no keep-alive and wait up to `1 + retry.max_rounds` LLM rounds
- LLM provider routing: `AiModel.protocol` stores the numeric protocol id; ids 3–20 route through `backend/src/llm/chat-model-registry.ts` (LangChain native classes — ChatZhipuAI/ChatAnthropic/ChatGoogleGenerativeAI/…), `azure` → AzureChatOpenAI, everything else (1/2) → ChatOpenAI + OpenAI-compatible base_url. The ids MUST stay in sync with the frontend registry `frontend/src/entity/supplier.ts`. Hunyuan/Xinghuo/Qianfan/MiniMax stay on protocol 1 (their native classes need multi-field credentials or target a different endpoint — see the registry header); Bedrock/Vertex/watsonx/llama_cpp/webllm are unsupported. `@mistralai/mistralai` is ESM-only — Jest maps it to CJS stubs (`backend/test/mocks/`, moduleNameMapper in `package.json` + `test/jest-e2e.json`)
- Table recall: keyword-fused ranking in `recallTables` (LLM keyword extraction → semantic-alias expansion → α·vector + (1-α)·keyword, explicit table mentions always retained; pure functions in `backend/src/datasource/table-recall.ts` + `backend/src/semantic/keyword-expansion.ts`); falls back to all checked tables. Keyword extraction ALWAYS runs (one LLM call per turn — picked-table clarify resumes included) and is not a parameter; the recall width is the runtime parameter `embedding.table_top_k` (default 3). The turn's keyword set (extracted ∪ alias-expanded) is the ONLY match source for metric definitions, naming rules and the semantic prompt decoration — when extraction yields nothing (provider failure / `EMPTY` / `ERROR:NOT_DATA_QUERY`) none of the three is injected. The old Terminology layer was removed — table/field `aliases` on the semantic layer are the recall synonyms. The SQL sample library (data-training) was removed too: `generate_sql` no longer receives few-shot Q→SQL examples; M-Schema, sample data, metrics/naming, custom prompts and semantic meanings remain
- Retrieval strategy params: 22 runtime parameters (4 `embedding.*` + 4 `clarify.*` + 5 `semantic.*` + 3 `metric.*`/`naming.*` + 3 M7 query-cost `quota.*`/`cache.*` + 1 `join.*` + 1 `retry.*` + 1 `intent_check.*`) in `backend/src/common/config/embedding-config.ts`, priority saved SystemVariable > env > code default; snapshot per chat task; admin parameter page validates strictly and rejects whole save on invalid input. Deliberately NOT parameters: keyword extraction (always on) and any similarity threshold (matching is exact keyword equality); `join.bridge_max_hops` (default 2; 1 = bridging off) caps the join-bridge BFS. `retry.max_rounds` (default 4; 0 = retries off) caps the SQL-regeneration rounds of one chat run. `intent_check.enabled` (default false; env `INTENT_CHECK_ENABLED`) turns on the intent cross-check gate.
- Clarify gate (ask-to-narrow): when a question matches ≥ `clarify.table_threshold` candidate tables and names none of them, the pipeline pauses (`clarify` SSE event, ChatRecord `clarifyStatus='pending'`, no SQL yet); the user answers via `POST /chat/record/:rid/clarify` (pick tables / supplement text / skip — resumes the SAME record); MCP `ask_question` returns `needs_clarification` and resumes via `clarify_record_id`. Candidates carry the effective `meaning` (comment fallback) and the payload may add `suggested_table_ids`; the generate_sql prompt gets a `{candidate_tables}` block while the record's clarify-round budget remains and recall narrowed the schema. Each pause increments `ChatRecord.clarifyRound`; `clarify.max_rounds` (default 1) caps pauses per record — above 1 the gate and `need_clarify` can ask again, supplement texts accumulate in `clarifyAnswer.texts`, and the previous round's candidate pool stays pickable (table picks are per-round, latest answer wins). `need_clarify.tables` (already parsed by `parseSqlResult`) is matched case-insensitively against the candidate pool; suggestions = current stuffed set + matched tables (or matched only when the stuffed set exceeds `max_select`), capped for the UI. Advisory only — resume still enforces `clarify.max_select`. The pause's round is distributed as a token in three places (SSE `clarify` frame `data.round`, the persisted clarify JSON `round`, MCP `needs_clarification` `round`) and echoed back by the client (`round` body field / `clarify_round`). Resume is single-writer: ONE conditional `updateMany` claims the record (`clarifyStatus='pending'`, plus `clarifyRound=round` when a token is supplied) BEFORE any streaming, so a double-click/retry or a stale round matches 0 rows and gets the same 400 `recordNotClarifying` without running the LLM/SQL. Omitting `round` (legacy client) falls back to a status-only claim — still single-writer, just not narrowable to a round
- Semantic layer (`backend/src/semantic/`): TableSemantic/FieldSemantic hold curated business meanings in three scopes (PERSONAL > WORKSPACE > GLOBAL; natural keys `datasourceId+tableName[+fieldName]`, no Table FK). Both tables also carry recall-only `aliases Json` (string[]): `SemanticService.expandKeywordsByAliases` resolves the effective row per natural key and folds a table name/field name into the LLM-extracted keyword CSV before table recall (exact, case-insensitive token match, max 10, gated by `semantic.enabled`; aliases themselves are NOT injected into the prompt, but they GATE what is — see the exact-keyword gate below). Natural-key uniqueness is DB-enforced by the partial unique indexes from migration `20261110130000_semantic_natural_key_unique` (not expressible in Prisma PSL); a concurrent create race retries the whole transaction once on P2002, then returns 409 `*.write_conflict`. Cross-layer edits by non-admins become SemanticChangeRequests (ws admin / uid 1 approves; approval applies payload + version history in ONE transaction; review() first claims the request with a conditional `updateMany(status='pending')`, so two concurrent approvals apply it once and the loser gets 400). Rule 2: when `semantic.enabled` and candidates carry meanings, only the top `semantic.max_tables` (default 3) are stuffed — it engages only when MORE candidates than the cap were recalled, so at the defaults (recall 3, cap 3) nothing is narrowed (raise `embedding.table_top_k` above the cap or lower the cap to make it bite; at the defaults an unnamed-table question goes to the clarify gate instead); `generate_sql` may answer `{"need_clarify":true,"reason":...}` which reuses the clarify flow. The parser (`generator.service.ts` `parseSqlResult`) maps `need_clarify`/`needClarify` + `reason` + `tables` — do not drop them, or a real ask-for-more degrades to "SQL is empty" (and the clarify card loses its preselection). Effective semantics are resolved for the FINAL stuffed set (single recalled table, forced/clarify picks, metric force-stuff, join bridges, degraded all-checked path), not just the rule-2 narrowed set, and then pass the exact-keyword gate: `matchedAnnotations` (keyword-expansion.ts) lets only the table meanings / field notes whose table name / field name or one of the effective row's aliases equals a keyword into the M-Schema — a table or field the user did not name keeps its raw DB comment, and with no keywords nothing curated is injected (the `{candidate_tables}` prompt block follows the same gate; the clarify card shown to the user still lists every meaning). Cached dimension enums keep `{value,label}` through `effectiveAnnotations` and render as `value(label)` in the M-Schema; `collectEnums` preserves labels for still-sampled values. `clarify.max_select` is enforced server-side on resume. Ingestion: admin UI `/set/semantic`, Excel import/export, and `POST /meta/semantic/import` guarded by ApiKeyGuard (`X-QUERYPRISM-APIKEY`/`X-QUERYPRISM-APISECRET`). Import rows accept `scope` (default WORKSPACE) + `enabled`, are written directly only with layer authority (PERSONAL: own rows; WORKSPACE: ws admin; GLOBAL: uid 1), and unauthorized rows fail per row (never auto-propose); exports carry `scope` and `aliases`
- Metric system + data standards (M4, `backend/src/semantic/metric-*.ts` / `standard.*`): MetricDef kinds atomic/modifier/period/derived/composite + DataStandard kinds unit/naming on the shared GovernedDictService governance (same scopes/approval/version table as M2, entityType `metric`/`standard`; definition JSON is snake-keyed and strictly parsed by `metric-policy.ts`). Runtime: a definition renders only when an extracted keyword equals its `name` or one of its `aliases` EXACTLY (`matchesKeyword`, case-insensitive — no substring, no vectors) → `<metric_definitions>` caliber block + force-stuffed atomic tables in runCore (after the clarify gate, before bridge expansion; `metric.enabled` / cap `metric.max_definitions`); a naming entry renders when its term/alias equals a keyword OR one of the stuffed schema's table/field names or comments (`schemaTerms` in m-schema.builder.ts; the naming step runs after the bridge expansion so it sees the final schema) → `<naming_rules>` (`naming.enabled`). Composite expressions are whitelist-tokenized; dangling refs/cycles skip the metric, never the request. Ingestion: `/set/metric` admin UI, six-sheet Excel, `/meta/metric|standard/import`; rows accept `scope` (default WORKSPACE) + `enabled` under the same per-layer direct-write rules, and exports carry `scope`. Derived/composite metrics need their OWN name as the keyword (never triggered by their atomic / operands alone); a modifier or period joins an atomic only when its own name is a keyword. Known limitation: metric recall depends on the extractor naming the metric exactly ("金额" does not hit 支付金额). Metric vectors are gone — no `vec_metric_def` collection, no `MetricDef.embedding` column, no write hook or backfill (migration `20261123190000_exact_keyword_matching_drop_metric_vector`)
- External metadata sync (M5, `backend/src/metadata-sync/`): workspace admins configure `MetadataSyncSource` rows (kind `HTTP_API`/`MCP`, target `semantic`/`metric`/`standard`, endpoint, optional cron + encrypted auth) at `/set/metadata-sync`. The runner resolves `createdBy` as the run-as identity (must still be a workspace admin), fetches a batch (top-level array or `{data|rows:[]}`, max 5000), and reuses `SemanticImportService.importJson` / `MetricImportService.importJsonMetrics|importJsonStandards` so validation/upsert/versioning stay in ONE place. Rows may carry `scope`, so the run-as identity must hold direct authority for the target layer (GLOBAL only when uid 1; unauthorized rows fail). Every attempt writes a `MetadataSyncRun` + audit row; secrets are AES-encrypted and never returned (`has_auth` only). Scheduling uses the CommonJS `cron` package with an in-process job map — single-instance only (a second replica would duplicate runs); 30s timeout, and triggers for the same source are serialized through an in-process FIFO queue (a second trigger waits instead of failing)
- Semantic regression suite (M6, `backend/src/regression/`): `RegressionCase` rows (standard question + per-case `tolerancePct`) are re-run through the FULL NL2SQL pipeline, then compared against `RegressionCase.baseline` using DB-side `COUNT(*)`/`SUM()` aggregates wrapped around the generated SQL (`buildVerifySql` in `regression-policy.ts` — NOT the LIMIT-capped sample rows, which cannot tell 5k from 100k). Beyond-tolerance growth flags the case: `row_count_inflated` (join fan-out) / `sum_inflated:<col>` (widened caliber). Column matching tolerates LLM alias drift (the same aggregate re-aliased `visit_cnt`/`visit_count` across runs): leftover columns whose sums sit within tolerance of exactly one counterpart are treated as renames (recorded in `delta.renamedColumns`, delta keyed by the baseline name); a rename riding on beyond-tolerance drift, duplicate-valued renames, and real column add/drop/swap still flag `schema_changed`. Triggers: governance APPROVALS only (semantic `review` + governed-dict `review` fire `RegressionTriggerService.onApproval`; direct writes/imports/sync do NOT auto-trigger) with a 30s debounce, plus manual `POST /system/regression/run` and ApiKey `POST /meta/regression/run` for CI. The trigger port lives in its own module (`regression-trigger.module`) so SemanticModule can fire it without joining the RegressionModule→ChatModule graph. The runner executes under a resolved run-as ws admin inside ONE ALS scope with `agent={type:'regression'}` (budget-exempt); it creates chats via direct `prisma.chat.create` (NEVER `chatService.start()` — `maintainChatLimit` would eat the admin's real conversations) with `origin=2`, and deletes them in finally (everything worth keeping is snapshotted on `RegressionRunCase`; `recordId` is a plain int, no FK). First run captures the baseline; new baselines are ONLY adopted via `POST /system/regression/run/:id/promote`. Known limitations: queue/debounce are in-process (single-instance, like the metadata-sync scheduler); `needs_clarify` questions are case-quality errors, not regressions
- LLM character budgets + SQL result cache (M7, `backend/src/quota/`): budgets are `QueryBudget` rows (subject `default`(subjectId 0 sentinel — PG unique indexes treat NULLs as distinct, so NULL would escape uniqueness)/`user`/`mcp_integration`/`assistant`; resolution own row > default row > unlimited) measuring daily LLM interaction CHARACTERS (full input prompt + output content; reasoning/thinking, embeddings and the admin `testConnection` ping are excluded). Every chat generator call is charged by `ChatService.withQuotaCharge`: the prompt is reserved BEFORE the provider stream via `QuotaService.reserveChars` (atomic `INSERT ... SELECT ... WHERE chars <= limit` + conditional upsert; a rejected call consumes nothing and concurrent bursts cannot overshoot), then output content is added via `chargeChars` (may overshoot by at most one response tail). `assertUnderBudget` is a read-only fast fail at `runPipeline`/`resumeClarified` entry. Subject attribution: `RequestContext.assistant > ctx.agent > user`; the MCP transport stamps `agent={type:'mcp_integration',id}`, regression stamps `{type:'regression'}` (exempt). Unlike the old question-count quota, `/regenerate`, analysis/predict, recommend-questions and the background guess call ARE counted; dashboard refreshes and `getRecordDataLive` still make no LLM calls. Migration `20261112090000_quota_llm_chars` clears the old question-count rows; usage resets at local midnight. Known limitations: the output tail can exceed the limit; a client disconnect may undercount the generated-but-unconsumed tail; subjects without a budget row are unlimited and not tracked. `quota.max_rows` caps one `DatasourceService.execSql` call (caller's smaller limit wins, larger is clamped); when a run returns at least the effective cap worth of rows, the result is tagged `truncated` + `limit` (conservative — an exact fit also flags; connectors never set the field, cache hits serve the tagged object), `toQueryPrismDataShape` forwards the flag, the chat stream emits an `info` frame (`chat.resultTruncated`, zh/en) after `sql-data`, and the frontend shows a `chat.data_truncated` banner under the chart (MCP `getRecordChartData` reports the persisted flag, falling back to the row estimate for old records). The cache (`cache.enabled`, default OFF) keys on sha256 of the LIMIT-appended effective SQL (different limits/row-permission WHEREs never cross-serve) + a per-workspace revision (`SystemVariable type='cache_rev'`) bumped on datasource rebind/sync/remove and Excel re-import — the only sites where data changes in place under identical SQL; semantic/metric/standard edits need no bump (they change the SQL itself). Known limitation: no pre-aggregation routing (a later atomic-metric `rollup_table` is the natural extension)

- Shared `SystemVariable` table: one key-value table for several modules. `system` (Name/Account/Email, read by row-permission filters) and `custom` (variables page) are owned by `/sys_variable`; `parameter` (ParameterService), `appearance` (AppearanceService) and `cache_rev` (QueryCacheService revision rows) belong to their own modules. `/sys_variable` lists, updates and deletes `system`/`custom` rows only (`OWNED_TYPES`) — a new row type stays out of that API, and code reading the table filters by `type`
- Chart images (MCP `return_img`): `buildG2Spec` (`backend/src/chart/chart-spec.builder.ts`) builds the G2 5.x spec g2-ssr renders. Transforms use G2 5.x names (`stackY` for pie, as in the frontend's `Pie.ts`) — G2 rejects unknown components. g2-ssr bounds requests (2 MB body, 64–4096 canvas, 8 s render) and survives a spec G2 rejects; see `backend/g2-ssr/README.md`
- Join relation versions: every `POST /table_relation/save/:dsId` runs in ONE transaction that increments `Datasource.relationVersion` and appends `DatasourceRelationVersion` (full X6 cells snapshot, `changedBy`). Runtime still reads `Datasource.tableRelation` (the latest); history is exposed via `POST /table_relation/versions/:dsId` and the editor's history drawer. `POST /table_relation/restore/:dsId/:version` writes a snapshot back and appends a NEW version (never rewrites history) and is audited; `POST /table_relation/compare/:dsId` diffs two saved versions as normalized FK edges (node positions ignored). Both are WsAdminGuard + workspace-scoped. There is still no per-version approval flow
- **Multi-step DB writes must run in ONE `prisma.$transaction`** (interactive form when a read informs a later write — dup checks, existence checks). A mid-sequence failure must never leave half-applied state (see permission/workspace/system-variable/user services for the pattern)
- **Vector search uses pgvector** (`VectorService`): cosine distance via `<=>`, HNSW indexes, tables in the unmanaged `vector_store` schema. If the extension/schema is missing, recall degrades to keyword-only instead of failing requests
- Chat history: Limited to 20 conversations
- Message data: Stored as JSON strings (query results, chart configs)
- g2-ssr: Nest calls `G2_SSR_HOST` over HTTP; when unreachable the MCP `mcp_question` tool omits the image block and the backend keeps working

## Working Rules

- Inspect `git status` and existing call sites/module patterns before editing; preserve unrelated dirty or untracked work.
- Prefer extending the existing module/service over adding a parallel abstraction. A new layer must name what it replaces; otherwise edit the original.
- Prefer the smallest change that preserves observable API/DB contracts. A rewrite needs a product reason, not a shortcut around reading existing code.
- Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Treat this file as durable guidance: derive versions, commands, ports, and paths from `package.json`, configs, and migrations — README/plan prose drifts.
- Misconfiguration should fail loud at startup/load. Silent fallback is allowed only where explicitly designed (e.g. vector recall degrading to keyword-only).
- Write down a feature's known limitations next to the code that owns it, so the next reader does not assume an unbuilt capability.
- A user-facing feature or API change lands with its docs and i18n keys in the same change. `README.md` and `README_zh.md` are a bilingual pair — update both.
- Commit messages are English and use Conventional Commits (`type(scope): summary`). Total length (subject + body) must be ≤200 characters; put detailed evidence in the PR body or turn report, not the message.

## Docs Worth Reading Before Sensitive Changes

- `backend/docs/postgres.md` — pgvector schema/indexes, vector_store permissions, test DB setup
- `docs/queryprism-migration.md` — one-off rename/DB upgrade steps (do not run these on fresh installs)
- `plan.md` is the original plan (SQLite, NestJS 10) and is historical — prefer this file and `package.json`

## Common Issues

- **Prisma migration:** Run `prisma:generate` after schema changes; `prisma migrate dev` for new migrations
- **pnpm native builds:** `backend/pnpm-workspace.yaml` keeps `allowBuilds` and `onlyBuiltDependencies` in sync (pnpm ≤10 ignores `allowBuilds`). If `better-sqlite3` / `sharp` / Prisma engines fail to build, check both lists
- **pgvector missing:** The baseline migration runs `CREATE EXTENSION vector` and creates schema `vector_store`; the DB role needs permission to create the extension. If the app log says vector search is disabled, run `pnpm prisma:deploy`
- **E2E database:** `pnpm test:e2e` derives `<DATABASE_URL database>_test`, resets it, and seeds it. It refuses to run if the derived name does not end in `_test`
- **Lint scripts mutate files:** both `lint` scripts pass `--fix`; review the diff before committing
- **Frontend dev won't start on type errors:** `npm run dev` runs `vue-tsc -b` first
- **Embedded CORS:** allowed origins are `FRONTEND_URL` + each Assistant's `domain`; unknown origins are rejected (fail-closed), so add the domain to the Assistant record
- **Port conflicts:** Backend 3000, frontend 5173, g2-ssr 3001
- **API prefix:** backend uses `/api/v1`, not `/api` (older notes/docs may say otherwise)