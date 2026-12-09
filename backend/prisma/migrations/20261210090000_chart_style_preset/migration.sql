-- Chart style presets: a named chart style saved per workspace and chart
-- type, so an AI-restyled look can be re-applied to later charts. Readable by
-- every workspace member; writable by the creator, a workspace admin or uid 1.
CREATE TABLE "ChartStylePreset" (
    "id" SERIAL NOT NULL,
    "oid" INTEGER NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "chartType" VARCHAR(16) NOT NULL,
    "style" JSONB NOT NULL,
    "createBy" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChartStylePreset_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ChartStylePreset_oid_chartType_idx" ON "ChartStylePreset"("oid", "chartType");
