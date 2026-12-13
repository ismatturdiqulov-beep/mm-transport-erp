-- ММ: запросы недостающих документов у контрагентов через бота (2026-12-13).
-- Одна строка = один документ одной машины/человека, запрошенный у контрагента.
-- requested → received (контрагент прислал фото, бот распознал и положил файл в «Входящие/Бот»)
--           → done (Исмат проверил и записал в карточку на сайте)
-- requested → declined («❌ Нет такого документа» — больше не спрашиваем; обязательный остаётся видимым на сайте).
-- Напоминание каждые 3 дня, не больше 5 раз; после 5-го без ответа — уведомление Исмату (owner_notified_at).
-- В карточку бот НИЧЕГО не пишет — только Исмат после проверки.

create table mm_doc_requests (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references companies(id),
  kontragent_id     uuid not null references kontragenty(id),
  transport_id      uuid references transport(id) on delete cascade,
  person_id         uuid references people(id) on delete cascade,
  doc_key           text not null,          -- ключ как на сайте: tech, osago, tp, lic, svid, pass, dlic…
  status            text not null default 'requested' check (status in ('requested', 'received', 'declined', 'done', 'cancelled')),
  asked_at          timestamptz not null default now(),
  reminders         int not null default 0,
  last_reminded_at  timestamptz,
  owner_notified_at timestamptz,
  files             jsonb not null default '[]',   -- [{path, side}] в app:/Документы/Входящие/Бот
  found             jsonb,                         -- что распознано: {num, from, to, plates, person, confidence}
  received_at       timestamptz,
  declined_at       timestamptz,
  done_at           timestamptz,
  created_at        timestamptz not null default now(),
  check ((transport_id is null) <> (person_id is null))
);
-- не больше одного открытого запроса на один документ одной машины/человека
create unique index mm_doc_requests_open on mm_doc_requests (coalesce(transport_id, person_id), doc_key)
  where status in ('requested', 'received');

alter table mm_doc_requests enable row level security;
create policy company_scoped on mm_doc_requests for all to authenticated
  using (company_id = current_profile_company_id() and company_access_allowed(company_id))
  with check (company_id = current_profile_company_id() and company_access_allowed(company_id));
create policy service_role_all on mm_doc_requests for all to service_role using (true) with check (true);

create trigger mm_audit after insert or update or delete on mm_doc_requests for each row execute function mm_audit();

-- ежедневно 05:00 UTC (10:00 Ташкент): напоминания по неотвеченным запросам
select cron.schedule(
  'mm-doc-requests-remind',
  '0 5 * * *',
  $$
  select net.http_post(
    url := 'https://otzerelogdbinclmalyp.supabase.co/functions/v1/mm-docs?mode=req-remind',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
