-- Answer feedback (item 19): one row per user per record — a 👍 (rating 1) or
-- 👎 (rating -1, optionally with a comment). Scoped by oid like the record; a
-- re-submit replaces the earlier verdict (unique (oid, recordId, uid)), so a
-- duplicate submit is idempotent. Deleting a chat cascades its records and
-- their feedback (the knowledge-gap triage of item 20 snapshots what it needs).
CREATE TABLE "ChatFeedback" (
    "id" SERIAL NOT NULL,
    "oid" INTEGER NOT NULL,
    "recordId" INTEGER NOT NULL,
    "uid" INTEGER NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChatFeedback_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ChatFeedback_oid_recordId_uid_key" ON "ChatFeedback"("oid", "recordId", "uid");

CREATE INDEX "ChatFeedback_oid_recordId_idx" ON "ChatFeedback"("oid", "recordId");

ALTER TABLE "ChatFeedback" ADD CONSTRAINT "ChatFeedback_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "ChatRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;
