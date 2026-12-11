-- Style themes: a named design-token theme (chart/style-theme.ts) saved per
-- workspace. One theme resolves to a ChartStyle per chart type, so a single
-- pick restyles a chat record or every view of a dashboard. Produced by the
-- style_theme LLM round (grounded by the enabled Agent Skills) or hand-edited.
-- Readable by every workspace member; writable by the creator, a workspace
-- admin or uid 1.
CREATE TABLE "StyleTheme" (
    "id" SERIAL NOT NULL,
    "oid" INTEGER NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "theme" JSONB NOT NULL,
    "prompt" VARCHAR(500),
    "skills" JSONB,
    "createBy" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StyleTheme_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "StyleTheme_oid_idx" ON "StyleTheme"("oid");
