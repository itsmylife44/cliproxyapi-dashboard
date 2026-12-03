#!/bin/sh
set -e

echo "[dashboard] Ensuring database tables exist..."
node <<'NODE'
const { Client } = require('pg');
const client = new Client({ connectionString: process.env.DATABASE_URL });

async function migrate() {
  try {
    await client.connect();
  } catch (e) {
    if (e.code === '28P01') {
      console.error('[dashboard] FATAL: Password authentication failed for PostgreSQL user.');
      console.error('[dashboard] This usually means POSTGRES_PASSWORD in your .env was changed after the database was first created.');
      console.error('[dashboard] PostgreSQL only reads POSTGRES_PASSWORD during initial volume creation.');
      console.error('[dashboard]');
      console.error('[dashboard] To fix, choose one of:');
      console.error('[dashboard]   1. Reset the volume (destroys data): docker compose down -v && docker compose up -d');
      console.error('[dashboard]   2. Update the DB password to match your .env:');
      console.error('[dashboard]      docker compose exec postgres psql -U cliproxyapi -c "ALTER USER cliproxyapi PASSWORD \'<POSTGRES_PASSWORD from .env>\';"');
      console.error('[dashboard]   3. Revert POSTGRES_PASSWORD in .env to the original value');
    } else {
      console.error('[dashboard] FATAL: Cannot connect to database:', e.message);
    }
    process.exitCode = 1;
    return;
  }
  let failed = false;

  try {
    // Acquire advisory lock — prevents concurrent migration from multiple containers
    await client.query('SELECT pg_advisory_lock(424242)');
    console.log('[dashboard] Acquired migration lock');

    await client.query(`
    -- Users table with isAdmin field
    CREATE TABLE IF NOT EXISTS "users" (
      "id" TEXT NOT NULL,
      "username" TEXT NOT NULL,
      "passwordHash" TEXT NOT NULL,
      "sessionVersion" INTEGER NOT NULL DEFAULT 0,
      "isAdmin" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "users_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "users_username_key" ON "users"("username");
    -- Add isAdmin column if missing (existing installs)
    DO $$ BEGIN
      ALTER TABLE "users" ADD COLUMN "isAdmin" BOOLEAN NOT NULL DEFAULT false;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "users" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;

    -- Model preferences table
    CREATE TABLE IF NOT EXISTS "model_preferences" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "excludedModels" TEXT[],
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "model_preferences_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "model_preferences_userId_key" ON "model_preferences"("userId");
    DO $$ BEGIN
      ALTER TABLE "model_preferences" ADD CONSTRAINT "model_preferences_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Sync tokens table
     CREATE TABLE IF NOT EXISTS "sync_tokens" (
       "id" TEXT NOT NULL,
       "userId" TEXT NOT NULL,
       "name" TEXT NOT NULL DEFAULT 'Default',
       "tokenHash" TEXT NOT NULL,
       "syncApiKey" TEXT,
       "lastUsedAt" TIMESTAMP(3),
       "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
       CONSTRAINT "sync_tokens_pkey" PRIMARY KEY ("id")
     );
     CREATE INDEX IF NOT EXISTS "sync_tokens_userId_idx" ON "sync_tokens"("userId");
     CREATE INDEX IF NOT EXISTS "sync_tokens_tokenHash_idx" ON "sync_tokens"("tokenHash");
    DO $$ BEGIN
      ALTER TABLE "sync_tokens" ADD CONSTRAINT "sync_tokens_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    -- Add syncApiKey column if missing (existing installs)
    DO $$ BEGIN
      ALTER TABLE "sync_tokens" ADD COLUMN "syncApiKey" TEXT;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    -- Remove revokedAt column if present (migration from soft-delete to hard-delete)
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='sync_tokens' AND column_name='revokedAt') THEN
        DELETE FROM "sync_tokens" WHERE "revokedAt" IS NOT NULL;
        ALTER TABLE "sync_tokens" DROP COLUMN "revokedAt";
      END IF;
    END $$;

    -- Agent model overrides table (stores MCP servers & custom plugins in overrides JSONB)
    CREATE TABLE IF NOT EXISTS "agent_model_overrides" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "overrides" JSONB NOT NULL DEFAULT '{}',
      "slim_overrides" JSONB NOT NULL DEFAULT '{}',
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "agent_model_overrides_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "agent_model_overrides_userId_key" ON "agent_model_overrides"("userId");
    DO $$ BEGIN
      ALTER TABLE "agent_model_overrides" ADD CONSTRAINT "agent_model_overrides_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    -- Add slim_overrides column if missing (existing installs)
    DO $$ BEGIN
      ALTER TABLE "agent_model_overrides" ADD COLUMN "slim_overrides" JSONB NOT NULL DEFAULT '{}';
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;

    -- User API keys table (per-user API keys with dual storage sync)
    CREATE TABLE IF NOT EXISTS "user_api_keys" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "key" TEXT NOT NULL,
      "name" TEXT NOT NULL DEFAULT 'Default',
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "expiresAt" TIMESTAMP(3),
      "spendLimit" DOUBLE PRECISION,
      "lastUsedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "user_api_keys_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "user_api_keys_key_key" ON "user_api_keys"("key");
    CREATE INDEX IF NOT EXISTS "user_api_keys_userId_idx" ON "user_api_keys"("userId");
    ALTER TABLE "user_api_keys" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE "user_api_keys" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
    ALTER TABLE "user_api_keys" ADD COLUMN IF NOT EXISTS "spendLimit" DOUBLE PRECISION;
    DO $$ BEGIN
      ALTER TABLE "user_api_keys" ADD CONSTRAINT "user_api_keys_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Config templates table (publishers share their config via share codes)
    CREATE TABLE IF NOT EXISTS "config_templates" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "shareCode" TEXT NOT NULL,
      "name" TEXT NOT NULL DEFAULT 'My Config',
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "config_templates_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "config_templates_userId_key" ON "config_templates"("userId");
    CREATE UNIQUE INDEX IF NOT EXISTS "config_templates_shareCode_key" ON "config_templates"("shareCode");
    CREATE INDEX IF NOT EXISTS "config_templates_shareCode_idx" ON "config_templates"("shareCode");
    DO $$ BEGIN
      ALTER TABLE "config_templates" ADD CONSTRAINT "config_templates_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Config subscriptions table (subscribers sync with a publisher's config)
    CREATE TABLE IF NOT EXISTS "config_subscriptions" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "templateId" TEXT NOT NULL,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "frozenConfig" JSONB,
      "previousConfig" JSONB,
      "subscribedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "lastSyncedAt" TIMESTAMP(3),
      CONSTRAINT "config_subscriptions_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "config_subscriptions_userId_key" ON "config_subscriptions"("userId");
    CREATE INDEX IF NOT EXISTS "config_subscriptions_templateId_idx" ON "config_subscriptions"("templateId");
    DO $$ BEGIN
      ALTER TABLE "config_subscriptions" ADD CONSTRAINT "config_subscriptions_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "config_subscriptions" ADD CONSTRAINT "config_subscriptions_templateId_fkey"
        FOREIGN KEY ("templateId") REFERENCES "config_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Provider key ownerships table (track who added which API keys)
    CREATE TABLE IF NOT EXISTS "provider_key_ownerships" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "provider" TEXT NOT NULL,
      "keyIdentifier" TEXT NOT NULL,
      "name" TEXT NOT NULL DEFAULT 'Unnamed Key',
      "keyHash" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "provider_key_ownerships_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "provider_key_ownerships_keyHash_key" ON "provider_key_ownerships"("keyHash");
    CREATE INDEX IF NOT EXISTS "provider_key_ownerships_userId_idx" ON "provider_key_ownerships"("userId");
    CREATE INDEX IF NOT EXISTS "provider_key_ownerships_provider_idx" ON "provider_key_ownerships"("provider");
    CREATE INDEX IF NOT EXISTS "provider_key_ownerships_provider_keyHash_idx" ON "provider_key_ownerships"("provider", "keyHash");
    DO $$ BEGIN
      ALTER TABLE "provider_key_ownerships" ADD CONSTRAINT "provider_key_ownerships_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    -- Add name column to provider_key_ownerships if missing (existing installs)
    DO $$ BEGIN
      ALTER TABLE "provider_key_ownerships" ADD COLUMN "name" TEXT NOT NULL DEFAULT 'Unnamed Key';
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;

    -- Provider OAuth ownerships table (track who connected which OAuth accounts)
    CREATE TABLE IF NOT EXISTS "provider_oauth_ownerships" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "provider" TEXT NOT NULL,
      "accountName" TEXT NOT NULL,
      "accountEmail" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "provider_oauth_ownerships_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "provider_oauth_ownerships_accountName_key" ON "provider_oauth_ownerships"("accountName");
    CREATE INDEX IF NOT EXISTS "provider_oauth_ownerships_userId_idx" ON "provider_oauth_ownerships"("userId");
    DO $$ BEGIN
      ALTER TABLE "provider_oauth_ownerships" ADD CONSTRAINT "provider_oauth_ownerships_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- System settings table (key-value store for global settings)
    CREATE TABLE IF NOT EXISTS "system_settings" (
      "id" TEXT NOT NULL,
      "key" TEXT NOT NULL,
      "value" TEXT NOT NULL,
      CONSTRAINT "system_settings_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "system_settings_key_key" ON "system_settings"("key");

    -- Custom providers table (user-defined OpenAI-compatible providers)
    CREATE TABLE IF NOT EXISTS "custom_providers" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "providerId" TEXT NOT NULL,
      "baseUrl" TEXT NOT NULL,
      "apiKeyHash" TEXT,
      "prefix" TEXT,
      "proxyUrl" TEXT,
      "headers" JSONB DEFAULT '{}',
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "custom_providers_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "custom_providers_providerId_key" ON "custom_providers"("providerId");
    CREATE INDEX IF NOT EXISTS "custom_providers_userId_idx" ON "custom_providers"("userId");
    CREATE INDEX IF NOT EXISTS "custom_providers_providerId_idx" ON "custom_providers"("providerId");
    DO $$ BEGIN
      ALTER TABLE "custom_providers" ADD CONSTRAINT "custom_providers_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    
    -- Add apiKeyEncrypted column if missing (existing installs upgrading to support auto-resync)
    DO $$ BEGIN
      ALTER TABLE "custom_providers" ADD COLUMN "apiKeyEncrypted" TEXT;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;

    -- Drop NOT NULL from apiKeyHash (existing installs upgrading to support keyless providers, e.g. local Ollama)
    DO $$ BEGIN
      ALTER TABLE "custom_providers" ALTER COLUMN "apiKeyHash" DROP NOT NULL;
    EXCEPTION WHEN others THEN NULL; END $$;

    -- Add isShared flag if missing (existing installs upgrading past 20260429000000_custom_provider_is_shared)
    DO $$ BEGIN
      ALTER TABLE "custom_providers" ADD COLUMN "isShared" BOOLEAN NOT NULL DEFAULT false;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    CREATE INDEX IF NOT EXISTS "custom_providers_isShared_idx" ON "custom_providers"("isShared");

    -- Provider groups table (grouping + ordering for custom providers)
    CREATE TABLE IF NOT EXISTS "provider_groups" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "color" TEXT,
      "sortOrder" INTEGER NOT NULL DEFAULT 0,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "provider_groups_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "provider_groups_userId_name_key" ON "provider_groups"("userId", "name");
    CREATE INDEX IF NOT EXISTS "provider_groups_userId_idx" ON "provider_groups"("userId");
    DO $$ BEGIN
      ALTER TABLE "provider_groups" ADD CONSTRAINT "provider_groups_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "custom_providers" ADD COLUMN "groupId" TEXT;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "custom_providers" ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "custom_providers" ADD CONSTRAINT "custom_providers_groupId_fkey"
        FOREIGN KEY ("groupId") REFERENCES "provider_groups"("id") ON DELETE SET NULL;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    CREATE INDEX IF NOT EXISTS "custom_providers_groupId_idx" ON "custom_providers"("groupId");
    ALTER TABLE "custom_providers" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE "custom_providers" ADD COLUMN IF NOT EXISTS "autoDiscoverModels" BOOLEAN NOT NULL DEFAULT false;

    -- Custom provider models table (model mappings for custom providers)
    CREATE TABLE IF NOT EXISTS "custom_provider_models" (
      "id" TEXT NOT NULL,
      "customProviderId" TEXT NOT NULL,
      "upstreamName" TEXT NOT NULL,
      "alias" TEXT NOT NULL,
      CONSTRAINT "custom_provider_models_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "custom_provider_models_customProviderId_idx" ON "custom_provider_models"("customProviderId");
    DO $$ BEGIN
      ALTER TABLE "custom_provider_models" ADD CONSTRAINT "custom_provider_models_customProviderId_fkey"
        FOREIGN KEY ("customProviderId") REFERENCES "custom_providers"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Custom provider excluded models table (excluded model patterns for custom providers)
    CREATE TABLE IF NOT EXISTS "custom_provider_excluded_models" (
      "id" TEXT NOT NULL,
      "customProviderId" TEXT NOT NULL,
      "pattern" TEXT NOT NULL,
      CONSTRAINT "custom_provider_excluded_models_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "custom_provider_excluded_models_customProviderId_idx" ON "custom_provider_excluded_models"("customProviderId");
    DO $$ BEGIN
      ALTER TABLE "custom_provider_excluded_models" ADD CONSTRAINT "custom_provider_excluded_models_customProviderId_fkey"
        FOREIGN KEY ("customProviderId") REFERENCES "custom_providers"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Audit logs table (track admin actions for compliance and security)
    CREATE TABLE IF NOT EXISTS "audit_logs" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "action" TEXT NOT NULL,
      "target" TEXT,
      "metadata" JSONB,
      "ipAddress" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "audit_logs_userId_idx" ON "audit_logs"("userId");
    CREATE INDEX IF NOT EXISTS "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");
    CREATE INDEX IF NOT EXISTS "audit_logs_action_idx" ON "audit_logs"("action");
    CREATE INDEX IF NOT EXISTS "audit_logs_target_idx" ON "audit_logs"("target");
    DO $$ BEGIN
      ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Usage records table (persistent usage tracking)
    CREATE TABLE IF NOT EXISTS "usage_records" (
      "id" TEXT NOT NULL,
      "authIndex" TEXT NOT NULL,
      "apiKeyId" TEXT,
      "userId" TEXT,
      "model" TEXT NOT NULL,
      "source" TEXT NOT NULL,
      "timestamp" TIMESTAMP(3) NOT NULL,
      "latencyMs" INTEGER NOT NULL DEFAULT 0,
      "inputTokens" INTEGER NOT NULL DEFAULT 0,
      "outputTokens" INTEGER NOT NULL DEFAULT 0,
      "reasoningTokens" INTEGER NOT NULL DEFAULT 0,
      "cachedTokens" INTEGER NOT NULL DEFAULT 0,
      "totalTokens" INTEGER NOT NULL DEFAULT 0,
      "failed" BOOLEAN NOT NULL DEFAULT false,
      "collectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "usage_records_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "usage_dedup_key" ON "usage_records"("authIndex", "model", "timestamp", "source", "totalTokens");
    CREATE INDEX IF NOT EXISTS "usage_records_userId_idx" ON "usage_records"("userId");
    CREATE INDEX IF NOT EXISTS "usage_records_apiKeyId_idx" ON "usage_records"("apiKeyId");
    CREATE INDEX IF NOT EXISTS "usage_records_authIndex_idx" ON "usage_records"("authIndex");
    CREATE INDEX IF NOT EXISTS "usage_records_timestamp_idx" ON "usage_records"("timestamp");
    CREATE INDEX IF NOT EXISTS "usage_records_model_idx" ON "usage_records"("model");
    CREATE INDEX IF NOT EXISTS "usage_records_source_idx" ON "usage_records"("source");
    CREATE INDEX IF NOT EXISTS "usage_records_userId_timestamp_idx" ON "usage_records"("userId", "timestamp");
    CREATE INDEX IF NOT EXISTS "usage_records_authIndex_timestamp_idx" ON "usage_records"("authIndex", "timestamp");
    CREATE INDEX IF NOT EXISTS "usage_records_collectedAt_idx" ON "usage_records"("collectedAt");
    DO $$ BEGIN
      ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_apiKeyId_fkey"
        FOREIGN KEY ("apiKeyId") REFERENCES "user_api_keys"("id") ON DELETE SET NULL;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    -- Add latencyMs column if missing (existing installs upgrading to 0.1.53+)
    DO $$ BEGIN
      ALTER TABLE "usage_records" ADD COLUMN "latencyMs" INTEGER NOT NULL DEFAULT 0;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    -- Add failure detail columns if missing (existing installs)
    DO $$ BEGIN
      ALTER TABLE "usage_records" ADD COLUMN "failureStatus" INTEGER;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "usage_records" ADD COLUMN "failureCode" TEXT;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;
    DO $$ BEGIN
      ALTER TABLE "usage_records" ADD COLUMN "failureBody" TEXT;
    EXCEPTION WHEN duplicate_column THEN NULL; END $$;

    -- Perplexity cookies table (stores session cookies for Perplexity Pro sidecar)
    CREATE TABLE IF NOT EXISTS "perplexity_cookies" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "cookieData" TEXT NOT NULL,
      "label" TEXT NOT NULL DEFAULT 'Default',
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "lastUsedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "perplexity_cookies_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "perplexity_cookies_userId_idx" ON "perplexity_cookies"("userId");
    CREATE INDEX IF NOT EXISTS "perplexity_cookies_isActive_idx" ON "perplexity_cookies"("isActive");
    DO $$ BEGIN
      ALTER TABLE "perplexity_cookies" ADD CONSTRAINT "perplexity_cookies_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    -- Collector state table (tracks last collection timestamp)
    CREATE TABLE IF NOT EXISTS "collector_state" (
      "id" TEXT NOT NULL,
      "lastCollectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "lastStatus" TEXT NOT NULL DEFAULT 'idle',
      "recordsStored" INTEGER NOT NULL DEFAULT 0,
      "errorMessage" TEXT,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "collector_state_pkey" PRIMARY KEY ("id")
    );

    -- Backup status enum (matches Prisma BackupStatus)
    DO $$ BEGIN
      CREATE TYPE "BackupStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'RESTORING');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;

    -- Backup type enum (matches Prisma BackupType)  
    DO $$ BEGIN
      CREATE TYPE "BackupType" AS ENUM ('MANUAL', 'SCHEDULED');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;

    -- Backup records table (stores backup metadata)
    CREATE TABLE IF NOT EXISTS "backup_records" (
      "id" TEXT NOT NULL,
      "filename" TEXT NOT NULL,
      "sizeBytes" BIGINT NOT NULL DEFAULT 0,
      "status" "BackupStatus" NOT NULL DEFAULT 'PENDING',
      "type" "BackupType" NOT NULL DEFAULT 'MANUAL',
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "completedAt" TIMESTAMP(3),
      "createdById" TEXT NOT NULL,
      "checksum" TEXT,
      "metadata" JSONB,
      CONSTRAINT "backup_records_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "backup_records_createdAt_idx" ON "backup_records"("createdAt");
    CREATE INDEX IF NOT EXISTS "backup_records_createdById_idx" ON "backup_records"("createdById");

    -- Backup schedule table (singleton for scheduled backup config)
    CREATE TABLE IF NOT EXISTS "backup_schedule" (
      "id" TEXT NOT NULL,
      "enabled" BOOLEAN NOT NULL DEFAULT false,
      "cronExpr" TEXT NOT NULL DEFAULT '0 3 * * *',
      "retention" INTEGER NOT NULL DEFAULT 7,
      "lastRun" TIMESTAMP(3),
      "nextRun" TIMESTAMP(3),
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "backup_schedule_pkey" PRIMARY KEY ("id")
    );

    ALTER TABLE "usage_records" ADD COLUMN IF NOT EXISTS "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE "usage_records" ADD COLUMN IF NOT EXISTS "cacheWrite1hTokens" INTEGER NOT NULL DEFAULT 0;

    -- Quota snapshots table (stores periodic account/model remaining quota history)
    CREATE TABLE IF NOT EXISTS "quota_snapshots" (
      "id" TEXT NOT NULL,
      "authIndex" TEXT NOT NULL,
      "provider" TEXT NOT NULL,
      "groupId" TEXT NOT NULL,
      "modelId" TEXT NOT NULL DEFAULT '',
      "remaining" DOUBLE PRECISION NOT NULL,
      "resetTime" TIMESTAMP(3),
      "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "quota_snapshots_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "quota_snapshots_capturedAt_idx" ON "quota_snapshots"("capturedAt");
    CREATE INDEX IF NOT EXISTS "quota_snapshots_authIndex_capturedAt_idx" ON "quota_snapshots"("authIndex", "capturedAt");
    CREATE INDEX IF NOT EXISTS "quota_snapshots_authIndex_groupId_modelId_capturedAt_idx" ON "quota_snapshots"("authIndex", "groupId", "modelId", "capturedAt");
    ALTER TABLE "quota_snapshots" ADD COLUMN IF NOT EXISTS "windowSeconds" INTEGER;
    ALTER TABLE "quota_snapshots" ADD COLUMN IF NOT EXISTS "usageModels" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

    CREATE TABLE IF NOT EXISTS "quota_reset_events" (
      "id" TEXT NOT NULL,
      "authIndex" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "quota_reset_events_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "quota_reset_events_authIndex_at_idx" ON "quota_reset_events"("authIndex", "at");

    -- quota_alert_channel is the only alert switch; carry over installs that only set the old flag.
    INSERT INTO "system_settings" ("id", "key", "value")
    SELECT gen_random_uuid()::text, 'quota_alert_channel', 'telegram'
    FROM "system_settings"
    WHERE "key" = 'telegram_alerts_enabled' AND "value" = 'true'
    ON CONFLICT ("key") DO NOTHING;
    DELETE FROM "system_settings" WHERE "key" = 'telegram_alerts_enabled';

    -- Auto-reset rules were renamed from per-window (5h/weekly) to short/long-term fields; carry saved values over.
    UPDATE "system_settings" s
    SET "value" = (
      SELECT jsonb_object_agg(
        e.k,
        jsonb_strip_nulls(jsonb_build_object(
          'shortTermThresholdPct', e.v->'fiveHourThresholdPct',
          'longTermThresholdPct', e.v->'weeklyThresholdPct',
          'minLongTermDaysLeft', e.v->'minWeeklyDaysLeft'
        )) || (e.v - 'fiveHourThresholdPct' - 'weeklyThresholdPct' - 'minWeeklyDaysLeft')
      )::text
      FROM jsonb_each(s."value"::jsonb) AS e(k, v)
    )
    WHERE s."key" = 'quota_auto_reset_rules'
      AND s."value" ~ '"(fiveHourThresholdPct|weeklyThresholdPct|minWeeklyDaysLeft)"';
    `);

    console.log('[dashboard] Tables ready');

  } catch (e) {
    console.error('[dashboard] FATAL: DB migration failed:', e.message);
    failed = true;
  } finally {
    // Release advisory lock — runs even on failure
    await client.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
    await client.end();
  }

  if (failed) {
    process.exitCode = 1;  // Let Node exit naturally after cleanup
  }
}

migrate();
NODE

# Only reach here if migration succeeded (non-zero exit from node stops the script)
echo "[dashboard] Starting server..."
exec node server.js
