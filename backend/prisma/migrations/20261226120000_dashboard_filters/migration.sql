-- Dashboard filters: dashboard-level filter definitions an author attaches to a
-- dashboard so its views can be re-queried with parameters (`{{name}}` in a
-- view's stored SQL — see dashboard-params.ts). A JSON array of
-- {name, label, type: enum|date_range|number_range|text, required, default,
--  multiple, options | optionSql {datasource, sql}}. Null = no filters (every
-- dashboard that predates this column).
ALTER TABLE "CoreDashboard" ADD COLUMN "filters" JSONB;
