-- Opt-in hourly model discovery per custom provider. Existing rows keep their manual mappings.
ALTER TABLE "custom_providers" ADD COLUMN IF NOT EXISTS "autoDiscoverModels" BOOLEAN NOT NULL DEFAULT false;
