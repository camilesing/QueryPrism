-- Answer consistency check (chat/answer-consistency.ts): one report per
-- LLM answer — the analysis text and the predict text — persisted so the
-- "a figure in this answer is not in the result" banner and the execution
-- details survive a reload. Null when that answer was never produced.
ALTER TABLE "ChatRecord" ADD COLUMN "analysisCheck" JSONB;
ALTER TABLE "ChatRecord" ADD COLUMN "predictCheck" JSONB;
