-- MM Transport — сверка Р/С с банковской выпиской (Excel сейчас, API позже) — 2026-12-05.
-- Каждая строка выписки, которую Исмат разобрал, запоминается здесь с уникальным ключом ref
-- (Excel: дата|№ док|направление|сумма; API: id документа банка) — повторная загрузка той же
-- или перекрывающейся выписки ничего не задвоит.
--   status 'linked'  — связана с записью кассы (kassa_id; у записи кассы тот же bank_ref);
--   status 'ignored' — не операция MM (например, деньги Ангрен Каолина на счёте MM) — note = почему.
-- Сами деньги/балансы здесь не считаются — это только память сверки.

create table mm_bank_lines (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  account     text not null,
  ref         text not null,
  date        date not null,
  doc_no      text,
  dir         text not null check (dir in ('in', 'out')),
  amount      numeric not null check (amount > 0),
  name        text,
  inn         text,
  purpose     text,
  status      text not null check (status in ('linked', 'ignored')),
  kassa_id    uuid references kassa(id) on delete set null,
  note        text,
  created_at  timestamptz not null default now(),
  unique (company_id, ref),
  check (status <> 'linked' or kassa_id is not null)
);

alter table mm_bank_lines enable row level security;
create policy company_scoped on mm_bank_lines for all to authenticated
  using (company_id = current_profile_company_id() and company_access_allowed(company_id))
  with check (company_id = current_profile_company_id() and company_access_allowed(company_id));
create policy service_role_all on mm_bank_lines for all to service_role using (true) with check (true);

create trigger mm_audit after insert or update or delete on mm_bank_lines for each row execute function mm_audit();
