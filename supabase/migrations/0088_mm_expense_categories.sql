-- MM Transport — шаг 5б апгрейда (2026-12-03): свои категории расходов Исмата.
-- Список хранится в настройках компании (company_settings.expense_cats), его можно
-- пополнять с сайта. У категории: id (не меняется), name, icon, shared (общий расход —
-- в шаге 6 будет делиться между собственниками по % из настроек), project (у расхода
-- указывается проект), hidden. Встроенные категории (топливо, ремонт и т.д.) остаются.
-- «Оплата перевозчику/контрагенту» сюда не входит: это обмен перечисление ↔ наличные
-- (шаг 5в), а не расход.

alter table company_settings add column expense_cats jsonb not null default '[]'::jsonb;
alter table kassa add column project text;

-- категории, которые назвал Исмат (2026-12-03) — только для его компании
update company_settings set expense_cats = '[
  {"id":"acc_salary","name":"Зарплата бухгалтера","icon":"👩‍💼","shared":true},
  {"id":"office_rent","name":"Аренда помещения и интернет","icon":"🏢","shared":true},
  {"id":"invest","name":"Инвестиции в проекты","icon":"📈","project":true},
  {"id":"own","name":"Собственные и прочие расходы","icon":"🏠"}
]'::jsonb
where company_id = (select id from companies where account_type = 'admin') and expense_cats = '[]'::jsonb;
