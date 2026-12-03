-- MM Transport — НДС по собственникам из реестра счёт-фактур (2026-12-03, схема Исмата).
-- Каждый месяц бухгалтер сдаёт отчёт по НДС с реестрами входящих (лист «Харид қилинган…»)
-- и исходящих («Реализация қилинган…») счёт-фактур. Исмат загружает Excel на сайт, каждую
-- строку относит к собственнику или «общая» (по %); выбор запоминается по СТИР фирмы
-- (company_settings.shares.vatStir). НДС Ангрен Каолина внутри ММ — Исмату (СТИР завода
-- в shares.vatAngrenStir); блок Ангрена свой НДС считает сам и с ММ не пересекается.
-- Минусовой НДС собственника не возвращается — остаётся у него зачётом (как предоплата в ГНИ)
-- на следующие месяцы. Перевод НДС из доли собственника в долю Исмата — отдельным шагом
-- (только с начала долей, 2027-01-01); до того месяц можно разобрать как тренировку.

create table mm_vat_months (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  month       text not null check (month ~ '^\d{4}-\d{2}$'),
  rows        jsonb not null default '[]'::jsonb,   -- [{dir:'in'|'out', name, stir, num, date, net, vat, assign}]
  totals      jsonb not null default '{}'::jsonb,   -- {owner_id:{out,in,net,creditPrev,pay,credit}}
  status      text not null default 'draft' check (status in ('draft', 'confirmed')),
  file_name   text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (company_id, month)
);

alter table mm_vat_months enable row level security;
create policy company_scoped on mm_vat_months for all to authenticated
  using (company_id = current_profile_company_id() and company_access_allowed(company_id))
  with check (company_id = current_profile_company_id() and company_access_allowed(company_id));
create policy service_role_all on mm_vat_months for all to service_role using (true) with check (true);

create trigger mm_audit after insert or update or delete on mm_vat_months for each row execute function mm_audit();

-- подтверждённый месяц не меняется и не удаляется с сайта
create or replace function mm_vat_month_guard() returns trigger language plpgsql as $$
begin
  if old.status = 'confirmed' then
    raise exception 'НДС за % уже подтверждён — изменить нельзя', old.month;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger mm_vat_month_guard before update or delete on mm_vat_months
  for each row execute function mm_vat_month_guard();

update company_settings set shares = shares || '{"vatAngrenStir":["301015952"],"vatStir":{}}'::jsonb
where company_id = (select id from companies where account_type = 'admin');
