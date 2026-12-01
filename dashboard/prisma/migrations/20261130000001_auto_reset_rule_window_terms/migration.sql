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
