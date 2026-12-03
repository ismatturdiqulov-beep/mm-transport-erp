-- MM Transport — шаг 6г апгрейда (2026-12-03): месячная выписка долей собственникам.
-- 1-го числа каждого месяца в 04:00 UTC (09:00 по Ташкенту) функция mm-share-statement
-- отправляет каждому собственнику в Telegram выписку его доли на Р/С за прошлый месяц.
-- Месяцы до даты старта долей (company_settings.shares.start) функция пропускает сама.
-- Секрет — из Vault по имени, как у остальных заданий.

select cron.schedule(
  'mm-share-statement-monthly',
  '0 4 1 * *',
  $$
  select net.http_post(
    url := 'https://otzerelogdbinclmalyp.supabase.co/functions/v1/mm-share-statement?mode=run',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
