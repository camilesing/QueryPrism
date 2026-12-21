# Changelog

## v0.9-beta — 2026-12-22

### Features
- Dashboard iframe embed links with password and expiry; embed content reads are rate-limited per link.
- Chart style layer: design-token themes grounded by Agent Skills, a follow-theme / independent-style switch, and AI restyle with a saved style.
- Semantic proposals: field roles and metrics proposed from sampled data.
- Chat pipeline gates with stable ids: generated SQL is cross-checked against the stated intent, filter values against their field's domain (retry, values card, clarify), and analysis numbers against the result (consistency check, rewrite once).
- Answer feedback: 👍/👎 with an optional note, surfaced on chat detail.
- Column permissions enforced in the chat pipeline; row-permission fragments are verified after the LLM merge.
- Result truncation is recorded and surfaced.
- Prompt hardening: untrusted text is fenced; the model receives the current date and a runtime-timezone parameter.
- Deterministic eval suite with a baseline diff, a data-file gate and answer cases; nightly eval and coverage workflow.
- Verification gates run on GitHub Actions; lint gains a file-size ratchet and import boundaries.
- MCP client connector pack with a setup guide.

### Fixes
- Chat streaming/records: stream writes target the captured record; live finish sets `record.finish` and stop aborts at once; Predict/Recommend streams abort on stop; a successful analysis or predict clears the stale error; `finishRecord` writes the log and record in one transaction.
- Chat SQL/parsing: 'top N' needs a word boundary; fractional thousands-separated numbers are one token; trailing-semicolon SQL is accepted; a CTE named after its table no longer hides it; row filters are verified in every scope and per table; the row-permission merge fails closed.
- Datasource: table/field sync applies its whole plan in one transaction; Excel sheets bind to one datasource and statements are scoped on the parsed tree (fail closed); SQLite files open read-only; an outer LIMIT is detected under the datasource dialect; abandoned Excel preview uploads are swept after a day.
- Permissions/auth: corrupt stored row rules deny their table; rules match SQL tables case-insensitively; embedded tokens reject the system admin by uid; upload routes cap multer memory buffering; no Vite dev origin as the production CORS default; the manual embedding backfill is admin-only.
- Metadata sync/skills: the MCP fetch refuses redirects like the HTTP path; the endpoint guard unwraps IPv4-mapped literals and adds Alibaba IMDS; SKILL_ROOTS never follows symlinks.
- Validation: mutating bodies go through class-validator DTOs (datasource, assistant, embedded, workspace, MCP, import-export, apikey); duplicate names and concurrent duplicates answer 400 instead of a Prisma 500.
- Dashboard/embedded: a tab move-in locks the canvas on collision; a resource cannot move into itself, a descendant or a leaf; aged-out password attempt windows are pruned; every embed domain is validated; a new advanced app starts from clean UI settings.
- Frontend races: list pages ignore responses of a previously selected item (metric, semantic, user, workspace, table fields, audit); a workspace switch commits local state only after the server accepts.
- i18n: the remaining hardcoded error strings go through `tr()` in both locales.
- Performance: a dashboard's chart queries run concurrently; `datasource.findAll` no longer includes every table, field and embedding; each AES key is derived once per process; concurrent local embeds share one model load.

## v0.8-beta — 2026-12-02

### Features
- SQL retry: rejected attempts feed back into `generate_sql` up to `retry.max_rounds` (default 4), with per-round SSE/log/quota; unfixable errors fail fast.
- Configurable recall width and join hops.
- Exact-keyword metric/naming/semantic matching; metric vectors removed.

### Fixes
- SQL validator/funnel/multi-statement hardening.
- Embedded-token/workspace isolation; production hardening.
- g2-ssr limits; MCP render timeout.
- Chat/frontend/i18n fixes.
