-- MM Transport — «Сотрудники» и налоги по зарплате (2026-12-03, решения Исмата).
-- Раньше в системе были только «водители». Теперь у человека:
--   position_doc  — должность по документам (Водитель / Директор / Менеджер / Бухгалтер / Другое);
--   position_fact — по факту, если отличается (Ишмуратов и Ниязов оформлены водителями,
--                   а по факту учредители — в рейсы/путёвки их система не предлагает);
--   salary        — официальный оклад в месяц, сум (основа НДФЛ 12% и ЕСП 12%);
--   tax_mode      — за чей счёт налоги: auto (по ПС/должности) / owner (собственник) / tenant (арендатор);
--   tax_owner_id, tax_kontragent_id — кого выбрали вручную.
-- Правила (Исмат): налоги учредителей — с их долей; директор (Исмат) и менеджер — Исмат;
-- водители арендаторов — Исмат (покрывает из плана); водители собственников — собственник.
-- Ставки — в company_settings.shares.payroll {ndfl, esp}.

alter table people
  add column position_doc text not null default 'Водитель',
  add column position_fact text,
  add column salary numeric,
  add column tax_mode text not null default 'auto' check (tax_mode in ('auto', 'owner', 'tenant')),
  add column tax_owner_id uuid references mm_owners(id),
  add column tax_kontragent_id uuid references kontragenty(id);

-- Ишмуратов и Ниязов: по документам водители, по факту учредители, налоги — с их долей
update people p set position_fact = 'Учредитель', tax_mode = 'owner', tax_owner_id = o.id
from mm_owners o
where o.kontragent_id = p.kontragent_id and o.company_id = p.company_id and not o.is_main;

-- Исмат — директор с окладом (оклад внесёт сам), налоги — его
insert into people (company_id, name, kontragent_id, active, position_doc, mehnat_registered, tax_mode, tax_owner_id)
select o.company_id, coalesce(k.name, 'Турдикулов Исматилла Собирович'), o.kontragent_id, true, 'Директор', true, 'owner', o.id
from mm_owners o left join kontragenty k on k.id = o.kontragent_id
where o.is_main and o.company_id = (select id from companies where account_type = 'admin')
  and not exists (select 1 from people p where p.company_id = o.company_id and p.kontragent_id = o.kontragent_id);

update company_settings set shares = shares || '{"payroll":{"ndfl":12,"esp":12}}'::jsonb
where company_id = (select id from companies where account_type = 'admin');
