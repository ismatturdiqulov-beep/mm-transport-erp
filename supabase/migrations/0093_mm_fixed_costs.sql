-- MM Transport — шаг 6д (2026-12-03, решения Исмата): постоянные расходы, комиссия банка,
-- общие расходы в долларах.
-- • company_settings.fixed_costs — шаблоны ежемесячных расходов: {id, name, cat, currency,
--   amount, day, wallet ('cash' / 'bank' / 'usd' = первый долларовый кошелёк), bankPart
--   (сколько сум перечислением с Р/С, остальное — из wallet), bankFee ('order' / 'none')}.
--   Оплата — по кнопке/напоминанию, НЕ сама (сумма может поменяться).
-- • kassa.fixed_ref = '<id шаблона>:<YYYY-MM>' — чтобы видеть, что за месяц уже оплачено.
-- • Категория «Обслуживание счёта» (общий расход) — для ежемесячной абонплаты банка.
-- • mm_share_shared_expense: расход из долларового кошелька переводится в сумы по курсу,
--   который передаёт сайт (курс пишется в примечание движения долей).
-- • Комиссия банка (category 'bank_fee') пишется отдельной записью, связанной с платежом
--   через pair_id: отменяется вместе с ним, а по долям идёт тому же, чей платёж.

alter table kassa add column fixed_ref text;
create index kassa_fixed_ref on kassa (company_id, fixed_ref) where fixed_ref is not null;
alter table company_settings add column fixed_costs jsonb not null default '[]'::jsonb;

update company_settings s set
  expense_cats = case when s.expense_cats @> '[{"id":"bank_service"}]' then s.expense_cats
                      else s.expense_cats || '[{"id":"bank_service","name":"Обслуживание счёта","icon":"🏦","shared":true}]'::jsonb end,
  fixed_costs = '[
    {"id":"fc_bank","name":"Обслуживание счёта","cat":"bank_service","currency":"UZS","amount":336000,"day":1,"wallet":"bank","bankPart":0,"bankFee":"none"},
    {"id":"fc_rent","name":"Аренда помещения","cat":"office_rent","currency":"USD","amount":150,"day":5,"wallet":"cash","bankPart":1000000,"bankFee":"order"},
    {"id":"fc_net","name":"Интернет и прочие расходы","cat":"office_rent","currency":"UZS","amount":400000,"day":5,"wallet":"cash","bankPart":0,"bankFee":"none"},
    {"id":"fc_acc","name":"Зарплата бухгалтера","cat":"acc_salary","currency":"USD","amount":300,"day":10,"wallet":"usd","bankPart":0,"bankFee":"none"}
  ]'::jsonb,
  shares = s.shares || '{"bankFees":{"orderPct":0.1,"orderFix":1120,"cardPct":0.5}}'::jsonb
where s.company_id = (select id from companies where account_type = 'admin');

drop function mm_share_shared_expense(uuid);
create function mm_share_shared_expense(p_kassa_id uuid, p_rate numeric default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  k kassa;
  s jsonb;
  pc jsonb;
  m mm_owners;
  o mm_owners;
  v_cur text;
  v_base numeric;
  v_part numeric;
  v_total numeric := 0;
  v_pair uuid := gen_random_uuid();
  v_note text;
begin
  select * into k from kassa where id = p_kassa_id;
  if not found or k.cancelled or k.type <> 'expense' or k.category = 'reversal' then return null; end if;
  select shares into s from company_settings where company_id = k.company_id;
  if s ->> 'start' is null or k.date < (s ->> 'start')::date then return null; end if;
  if coalesce(s -> 'wallets', '["bank"]'::jsonb) ? k.wallet then return null; end if;
  if not exists (select 1 from company_settings cs, jsonb_array_elements(cs.expense_cats) c
                 where cs.company_id = k.company_id and c ->> 'id' = k.category and (c ->> 'shared')::boolean) then return null; end if;
  if exists (select 1 from mm_share_alloc where kassa_id = k.id and kind = 'shared_exp') then return null; end if;
  select currency into v_cur from kassa_wallets where company_id = k.company_id and id = k.wallet;
  if v_cur = 'USD' then
    if p_rate is null or p_rate <= 0 then raise exception 'Для расхода в долларах нужен курс'; end if;
    v_base := round(k.amount * p_rate);
    v_note := ' (' || k.amount || ' $ × ' || p_rate || ')';
  else
    v_base := k.amount; v_note := '';
  end if;
  select x into pc from jsonb_array_elements(s -> 'pcts') x where (x ->> 'from')::date <= k.date order by (x ->> 'from')::date desc limit 1;
  if pc is null then return null; end if;
  select * into m from mm_owners where company_id = k.company_id and is_main and active limit 1;
  for o in select * from mm_owners where company_id = k.company_id and active and not is_main loop
    v_part := round(v_base * coalesce((pc -> 'p' ->> o.id::text)::numeric, 0) / 100);
    if v_part > 0 then
      insert into mm_share_alloc (company_id, date, owner_id, amount, kind, kassa_id, pair_id, note)
      values (k.company_id, k.date, o.id, -v_part, 'shared_exp', k.id, v_pair, coalesce(k.description, '') || ' — ' || (pc -> 'p' ->> o.id::text) || '%' || v_note);
      v_total := v_total + v_part;
    end if;
  end loop;
  if v_total > 0 then
    insert into mm_share_alloc (company_id, date, owner_id, amount, kind, kassa_id, pair_id, note)
    values (k.company_id, k.date, m.id, v_total, 'shared_exp', k.id, v_pair, coalesce(k.description, '') || ' — доли остальных' || v_note);
  end if;
  return (select coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) from mm_share_alloc a where a.pair_id = v_pair);
end $$;
revoke execute on function mm_share_shared_expense(uuid, numeric) from public, anon;
grant execute on function mm_share_shared_expense(uuid, numeric) to authenticated;
