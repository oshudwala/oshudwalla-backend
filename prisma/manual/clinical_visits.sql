BEGIN;
CREATE TABLE "clinical_visits" (
    "id" UUID PRIMARY KEY,
    "ownerId" UUID NOT NULL REFERENCES "users"("id") ON UPDATE CASCADE ON DELETE RESTRICT,
    "record" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "clinical_visits_ownerId_createdAt_idx" ON "clinical_visits" ("ownerId", "createdAt");
ALTER TABLE "clinical_visits" ENABLE ROW LEVEL SECURITY;
COMMIT;
