-- Disabled providers stay in CLIProxyAPI with `disabled: true`. Existing rows stay enabled.
ALTER TABLE "custom_providers" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;
