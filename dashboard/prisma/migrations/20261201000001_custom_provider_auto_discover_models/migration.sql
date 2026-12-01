ALTER TABLE "custom_providers" ADD COLUMN IF NOT EXISTS "autoDiscoverModels" BOOLEAN NOT NULL DEFAULT false;
