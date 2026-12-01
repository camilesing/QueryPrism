# Changelog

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
