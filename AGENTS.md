# QueryPrism - Agent Instructions

QueryPrism is a data-visualization chatbot (natural language → LLM-generated SQL + charts), multi-workspace (tenant-scoped), with dashboards, embedded assistants and an MCP server.

Monorepo of independent projects — no workspace. **pnpm for `backend/`**, **npm for `frontend/` and `backend/g2-ssr/`**. `backend/pnpm-workspace.yaml` allow-lists postinstall builds (`allowBuilds` / `onlyBuiltDependencies` in sync; pnpm ≤10 ignores `allowBuilds`).

## Project Structure

- `backend/` — NestJS API (port 3000, prefix `/api/v1`); `src/skill/` Agent Skill loader; `prisma/` schema + migrations; `docs/postgres.md`
- `frontend/` — Vue 3 SPA (port 5173)
- `backend/g2-ssr/` — standalone G2 chart→PNG microservice (port 3001), NOT part of the Nest build
- `docs/` — `implementation-notes.md` (indexed below), `roles-and-permissions.md`, migration notes; `plan.md` is historical
- `mcp-connector/` — MCP client connector pack; keep in step with `backend/src/mcp/`

## Backend

NestJS + Prisma + PostgreSQL 18/pgvector + LangChain.js. Setup: `docker compose up -d db`, then in `backend/`: `pnpm install`, `pnpm run prisma:generate` (re-run after schema changes), `prisma:migrate`, `prisma:seed` (`admin`/`admin`, e2e fixture).

Commands: `start:dev` · `build` · `test` (unit, no DB) · `test:e2e` (compose DB, resets `<db>_test`) · `lint` (auto-fixes, review the diff) · `eval` (deterministic, diffed against `src/eval/baseline.json`).

**Verification gate:** `pnpm run build && pnpm run lint && pnpm run test && pnpm run test:e2e`. `backend/g2-ssr` is excluded (own `npm run build` / `npm test`).

Hard rules:
- `DATABASE_URL` must be a PostgreSQL URL — startup fails fast (`backend/.env.example`). With `NODE_ENV=production`, `JWT_SECRET`, `AES_KEY` and `EMBEDDED_SIGN_SECRET` must be private values
- Workspace isolation: business rows carry `oid`. Every tenant-data query MUST filter by the current user's `oid` (`DatasourceService.currentOid()`); system admin is uid 1
- Response protocol: success `{ success: true, code: 0, msg: 'success', data }`; errors are plain-text bodies carrying the HTTP status
- No global auth guard — controllers opt in with `@UseGuards(JwtAuthGuard)`; `AdminGuard` (uid 1) / `WsAdminGuard` run AFTER it. JWT header `X-QUERYPRISM-TOKEN: Bearer <jwt>`; use `@CurrentUser()` / `RequestContext.getUser()`
- CORS is dynamic — `FRONTEND_URL` + each Assistant's `domain`, fail-closed for unknown origins
- i18n: user-facing strings via `tr('module.key')` (`common/i18n/translate.ts`); add keys to BOTH `src/i18n/en/` and `zh-CN/`
- DTO validation is global (`I18nValidationPipe`, `whitelist` + `transform`); declare `class-validator` DTOs, never trust raw bodies
- **Multi-step DB writes run in ONE `prisma.$transaction`** (interactive form when a read informs a later write); never leave half-applied state
- **Vector search uses pgvector** (`VectorService`, unmanaged `vector_store` schema; DB role needs `CREATE EXTENSION vector` — if vector search is disabled, run `prisma:deploy`). Prisma `embedding Json` columns are the source of truth, the index is rebuildable; a missing extension degrades recall to keyword-only. Excel imports go to the unmanaged `excel_store` schema

## Frontend

Vue 3, TypeScript, Vite, Element Plus (`element-plus-secondary` fork), AntV G2, Pinia, Vue Router 4. `npm install`, then `dev` (`vue-tsc -b` first — type errors block startup) · `build` · `preview` · `lint` (auto-fixes) · `check:i18n` (en/zh-CN key parity).

- Path alias `@` → `src/`; strict TS. Build targets Chrome 81 with `@vitejs/plugin-legacy` — avoid newer browser APIs
- Element Plus auto-import via `unplugin-vue-components-secondary` + `ElementPlusResolver`
- API base URL `VITE_API_BASE_URL` (dev `http://localhost:3000/api/v1`, prod `./api/v1`). `src/utils/request.ts` unwraps `{ code: 0, data }`; auth headers `X-QUERYPRISM-TOKEN` + `X-QUERYPRISM-ASSISTANT-*`
- Hash router. i18n: `src/i18n/en.json` + `zh-CN.json`; keep keys aligned

## Testing

- Unit: colocated `src/**/*.spec.ts`, Jest + ts-jest, no DB. E2E: `test/*.e2e-spec.ts` (`maxWorkers: 1`); setup derives `<DATABASE_URL database>_test`, refuses a name not ending in `_test`, runs `prisma migrate reset`; new specs build resources in `beforeEach` via `test/helpers/factories.ts` and clean up in `afterEach`
- Audit writes are fire-and-forget — use `test/helpers/wait-for.ts`. `@mistralai/mistralai` is ESM-only; Jest maps it to CJS stubs (`backend/test/mocks/`)
- Frontend has no test framework — typecheck with `npm run build`. g2-ssr: `npm test`
- Report what actually ran; a filter that matches nothing proves nothing

## Code Quality

- `max-lines` ratchet (both `eslint.config.ts`): backend src 900 / spec+test 2500, frontend ts 900 / vue 1600. Files past a cap are pinned at their current count — growing one fails lint, so lower the baseline in the same change (reviewed growth may raise it)
- Layering (`no-restricted-imports`): backend `llm→chat` and `common→business` banned (exception: datasource→chat `sql-safety.service`); frontend `api|stores→views|components` and `utils→views` banned (utils→stores allowed for `request.ts`)

## API Design

Prefix `/api/v1`; semantics in `docs/implementation-notes.md` § API Design.

- `/login`, `/user`, `/system/workspace`, `/datasource`, `/table_relation`, `/recommended_problem`, `/ds_permission`, `/sys_variable`
- `/chat` — `POST /chat/question` SSE; `/chat/record/:rid/{feedback,clarify,chart-style}`
- `/dashboard`, `/dashboard/embed`, `/embed/dashboard/:token` (public iframe), `/chart/style`, `/chart/style/themes`
- `/system/{skills,custom_prompt,aimodel,parameter,appearance,audit,apikey,embedded,assistant,mcp-integration,metadata-sync,regression,quota}`, `/meta/regression/run`, `/assistant`, `/mcp` (Streamable HTTP MCP server)

## Implementation Notes Index

Per-feature detail: `docs/implementation-notes.md` (read before touching a feature) — SQL retry loop and pipeline gates · Table recall · Clarify gate · Prompt injection fencing · Prompt current time · Chart analysis consistency check · Chart type selection · Semantic layer · Metric system + data standards · Retrieval strategy params · LLM provider routing · LLM character budgets + SQL result cache · Style themes · Chart style layer · Chart images · Agent Skills · Dashboard embed links · Dashboard SQL views + filters · External metadata sync · Semantic regression suite · Join relation versions · Shared SystemVariable table · Chat streaming (SSE) · Black-box hardening.

## Working Rules

- Inspect `git status` and existing call sites/module patterns before editing; preserve unrelated dirty or untracked work.
- Prefer extending the existing module/service over adding a parallel abstraction. A new layer must name what it replaces; otherwise edit the original.
- Prefer the smallest change that preserves observable API/DB contracts. A rewrite needs a product reason, not a shortcut around reading existing code.
- Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Treat this file as durable guidance: derive versions, commands, ports, and paths from `package.json`, configs, and migrations — README/plan prose drifts.
- Keep this file under 8192 characters: new detail goes to `docs/implementation-notes.md`, only its index entry here.
- Misconfiguration should fail loud at startup/load. Silent fallback is allowed only where explicitly designed (e.g. vector recall degrading to keyword-only).
- Write down a feature's known limitations next to the code that owns it, so the next reader does not assume an unbuilt capability.
- A user-facing feature or API change lands with its docs and i18n keys in the same change. `README.md` and `README_zh.md` are a bilingual pair — update both.
- Commit messages are English and use Conventional Commits (`type(scope): summary`). Total length (subject + body) must be ≤200 characters; put detailed evidence in the PR body or turn report, not the message.
