-- A rejected SQL round keeps the registered gate that rejected it (and the
-- stage + localized error) on its own ChatLog row, so the execution details
-- can name the checkpoint after a reload. Null for every other step.
ALTER TABLE "ChatLog" ADD COLUMN "detail" JSONB;
