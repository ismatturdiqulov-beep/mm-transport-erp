-- MM Transport — коды налогов (2026-12-03, данные Исмата):
--   46  — НДФЛ с зарплаты, 12%;  36 — ЕСП с зарплаты, 12%;  186 — НДФЛ с аренды имущества, 12%.
-- Налоги платятся разными платёжками с разными кодами, поэтому платёжка делится по долям
-- по СВОЕМУ отчёту: 46 — НДФЛ сотрудников, 36 — ЕСП сотрудников, 186 — НДФЛ с аренды.
-- Коды НДС и налога на прибыль Исмат уточнит позже — список кодов в настройках (shares.taxCodes),
-- его можно дополнить. kassa.tax_code — код налога у записи расхода «Налоги».

alter table kassa add column tax_code text;

update company_settings set shares = shares || '{"taxCodes":[
  {"code":"46","name":"НДФЛ с зарплаты","kind":"ndfl"},
  {"code":"36","name":"ЕСП с зарплаты","kind":"esp"},
  {"code":"186","name":"НДФЛ с аренды имущества","kind":"rent"}
]}'::jsonb
where company_id = (select id from companies where account_type = 'admin');
