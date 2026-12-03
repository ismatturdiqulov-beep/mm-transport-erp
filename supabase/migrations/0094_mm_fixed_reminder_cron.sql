-- MM Transport — шаг 6д (2026-12-03): ежедневное напоминание о постоянных расходах.
-- Каждый день в 04:05 UTC (09:05 по Ташкенту) функция mm-share-statement?mode=fixed
-- напоминает Исмату о неоплаченных за месяц постоянных расходах: в день оплаты и потом
-- раз в 3 дня. Работает с месяца старта долей (company_settings.shares.start).

select cron.schedule(
  'mm-fixed-costs-reminder-daily',
  '5 4 * * *',
  $$
  select net.http_post(
    url := 'https://otzerelogdbinclmalyp.supabase.co/functions/v1/mm-share-statement?mode=fixed',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
