-- Dashboard embed links: an iframe link to ONE dashboard with basic access
-- control — an unguessable public token, an optional bcrypt password, an
-- optional expiry, a revocable status and an optional parent-origin whitelist.
-- Sessions are versioned: every credential / reach change bumps sessionVersion.
CREATE TABLE "DashboardEmbed" (
    "id" SERIAL NOT NULL,
    "oid" INTEGER NOT NULL,
    "dashboardId" INTEGER NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "token" VARCHAR(64) NOT NULL,
    "passwordHash" TEXT,
    "domain" TEXT,
    "expiresAt" TIMESTAMP(3),
    "status" VARCHAR(16) NOT NULL DEFAULT 'active',
    "runAsUid" INTEGER NOT NULL,
    "sessionVersion" INTEGER NOT NULL DEFAULT 0,
    "createBy" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DashboardEmbed_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DashboardEmbed_token_key" ON "DashboardEmbed"("token");

CREATE INDEX "DashboardEmbed_oid_idx" ON "DashboardEmbed"("oid");

CREATE INDEX "DashboardEmbed_oid_dashboardId_idx" ON "DashboardEmbed"("oid", "dashboardId");
