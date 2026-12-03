-- MM Transport — шаг 6в апгрейда (2026-12-03): автоматика долей.
-- 1) Дозвол/ТИР выдан на ПС собственника (не главного): льготная цена переносится с его доли
--    в долю Исмата (МИНТРАНС/AIRCUZ — деньги Исмата), а начисление в его акте сверки сразу
--    закрывается оплатой «с доли на Р/С» (решение 2026-12-03: акт без двойного долга).
--    mm_share_doc_charge(finance_id) — вызывается сайтом сразу после начисления.
-- 2) Общий расход (категория с флагом shared), оплаченный НЕ с Р/С (наличные Исмата):
--    доли остальных по процентам на дату переходят в долю Исмата.
--    mm_share_shared_expense(kassa_id) — вызывается сайтом после записи расхода.
-- 3) Отмена: отмена начисления (откат передачи) отменяет и оплату с доли, и перенос долей;
--    отмена расхода в кассе отражает перенос долей с обратным знаком (триггер сторно).
-- Всё только с даты старта долей (company_settings.shares.start). До старта — ничего.

alter table finance add column pays_finance_id uuid references finance(id);

-- общая логика отмены строки акта сверки: + оплата с доли и перенос долей
create or replace function mm_reverse_finance(p_id uuid, p_reason text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  f finance;
  fr finance;
  fl fleet;
  v_delta numeric;
  v_desc text;
  v_pay uuid;
  v_sub jsonb;
  v_out jsonb := jsonb_build_object('finance', '[]'::jsonb, 'fleet', '[]'::jsonb, 'alloc', '[]'::jsonb);
begin
  select * into f from finance where id = p_id for update;
  if not found or f.cancelled then return v_out; end if;
  if f.category = 'reversal' then raise exception 'Это сама отмена — её отменить нельзя'; end if;
  update finance set cancelled = true, cancel_reason = p_reason where id = f.id;
  v_desc := '↩ Отмена: ' || coalesce(f.description, '') || ' — ' || p_reason;
  if f.type = 'charge' then
    insert into finance (company_id, date, fleet_id, kontragent_id, person_name, type, category, description, amount, paid, wallet, reverses_id)
    values (f.company_id, (now() at time zone 'Asia/Tashkent')::date, f.fleet_id, f.kontragent_id, f.person_name, 'payment', 'reversal', v_desc, 0, f.amount, f.wallet, f.id)
    returning * into fr;
    v_delta := f.amount;
  else
    insert into finance (company_id, date, fleet_id, kontragent_id, person_name, type, category, description, amount, paid, wallet, reverses_id)
    values (f.company_id, (now() at time zone 'Asia/Tashkent')::date, f.fleet_id, f.kontragent_id, f.person_name, 'charge', 'reversal', v_desc, coalesce(nullif(f.paid, 0), f.amount), 0, f.wallet, f.id)
    returning * into fr;
    v_delta := -coalesce(nullif(f.paid, 0), f.amount);
  end if;
  v_out := jsonb_set(v_out, '{finance}', (v_out -> 'finance') || to_jsonb(fr));
  v_out := jsonb_set(v_out, '{finance}', (v_out -> 'finance') || (select to_jsonb(x) from finance x where x.id = f.id));
  if f.fleet_id is not null then
    update fleet set balance = balance + v_delta,
      ops = coalesce(ops, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('id', gen_random_uuid()::text,
              'type', case when v_delta > 0 then 'payment' else 'charge' end, 'cat', 'reversal', 'desc', v_desc,
              'amount', abs(v_delta), 'date', (now() at time zone 'Asia/Tashkent')::date, 'person', f.person_name))
    where id = f.fleet_id returning * into fl;
    v_out := jsonb_set(v_out, '{fleet}', (v_out -> 'fleet') || jsonb_build_object('id', fl.id, 'balance', fl.balance, 'ops', fl.ops));
  end if;
  -- оплата этого начисления с доли на Р/С (шаг 6в) — отменяется вместе с ним
  for v_pay in select id from finance where pays_finance_id = f.id and not cancelled loop
    v_sub := mm_reverse_finance(v_pay, p_reason);
    v_out := jsonb_set(v_out, '{finance}', (v_out -> 'finance') || (v_sub -> 'finance'));
    v_out := jsonb_set(v_out, '{fleet}', (v_out -> 'fleet') || (v_sub -> 'fleet'));
  end loop;
  -- перенос долей по этому начислению — обратной записью
  with ins as (
    insert into mm_share_alloc (company_id, date, owner_id, amount, kind, finance_id, note)
    select a.company_id, (now() at time zone 'Asia/Tashkent')::date, a.owner_id, -a.amount, a.kind, a.finance_id, 'отмена: ' || p_reason
    from mm_share_alloc a where a.finance_id = f.id and a.kind in ('dozv', 'tir') and a.note not like 'отмена:%'
    returning *)
  select v_out || jsonb_build_object('alloc', coalesce(jsonb_agg(to_jsonb(ins)), '[]'::jsonb)) into v_out from ins;
  return v_out;
end $$;

-- дозвол/ТИР на ПС собственника → перенос долей + оплата начисления с доли
create or replace function mm_share_doc_charge(p_finance_id uuid)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  f finance;
  o mm_owners;
  m mm_owners;
  v_start date;
  fp finance;
  fl fleet;
  v_pair uuid := gen_random_uuid();
  v_desc text;
begin
  select * into f from finance where id = p_finance_id;
  if not found or f.cancelled or f.type <> 'charge' or f.category not in ('dozv', 'tir') then return null; end if;
  select (shares ->> 'start')::date into v_start from company_settings where company_id = f.company_id;
  if v_start is null or f.date < v_start then return null; end if;
  select ow.* into o from mm_owners ow join fleet fl2 on fl2.kontragent_id = ow.kontragent_id
    where fl2.id = f.fleet_id and ow.company_id = f.company_id and ow.active and not ow.is_main;
  if not found then return null; end if;                       -- не машина собственника (или машина Исмата)
  select * into m from mm_owners where company_id = f.company_id and is_main and active limit 1;
  if not found then return null; end if;
  if exists (select 1 from mm_share_alloc where finance_id = f.id) then return null; end if;   -- уже сделано
  v_desc := 'Оплачено с доли на Р/С: ' || coalesce(f.description, '');
  insert into mm_share_alloc (company_id, date, owner_id, amount, kind, finance_id, pair_id, note)
  values (f.company_id, f.date, o.id, -f.amount, f.category, f.id, v_pair, coalesce(f.description, '') || ' — ' || coalesce(f.person_name, '')),
         (f.company_id, f.date, m.id,  f.amount, f.category, f.id, v_pair, coalesce(f.description, '') || ' — от ' || o.name);
  insert into finance (company_id, date, fleet_id, kontragent_id, person_name, type, category, description, amount, paid, pays_finance_id)
  values (f.company_id, f.date, f.fleet_id, f.kontragent_id, f.person_name, 'payment', 'share_pay', v_desc, 0, f.amount, f.id)
  returning * into fp;
  update fleet set balance = balance + f.amount,
    ops = coalesce(ops, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('id', gen_random_uuid()::text,
            'type', 'payment', 'cat', 'share_pay', 'desc', v_desc, 'amount', f.amount, 'date', f.date, 'person', f.person_name))
  where id = f.fleet_id returning * into fl;
  return jsonb_build_object('finance', jsonb_build_array(to_jsonb(fp)),
    'fleet', jsonb_build_array(jsonb_build_object('id', fl.id, 'balance', fl.balance, 'ops', fl.ops)),
    'alloc', (select jsonb_agg(to_jsonb(a)) from mm_share_alloc a where a.pair_id = v_pair));
end $$;

-- общий расход из наличных Исмата → доли остальных по процентам переходят Исмату
create or replace function mm_share_shared_expense(p_kassa_id uuid)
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
  v_part numeric;
  v_total numeric := 0;
  v_pair uuid := gen_random_uuid();
begin
  select * into k from kassa where id = p_kassa_id;
  if not found or k.cancelled or k.type <> 'expense' or k.category = 'reversal' then return null; end if;
  select shares into s from company_settings where company_id = k.company_id;
  if s ->> 'start' is null or k.date < (s ->> 'start')::date then return null; end if;
  if coalesce(s -> 'wallets', '["bank"]'::jsonb) ? k.wallet then return null; end if;          -- с Р/С — размечается подсказкой
  if not exists (select 1 from company_settings cs, jsonb_array_elements(cs.expense_cats) c
                 where cs.company_id = k.company_id and c ->> 'id' = k.category and (c ->> 'shared')::boolean) then return null; end if;
  if exists (select 1 from mm_share_alloc where kassa_id = k.id and kind = 'shared_exp') then return null; end if;
  select x into pc from jsonb_array_elements(s -> 'pcts') x where (x ->> 'from')::date <= k.date order by (x ->> 'from')::date desc limit 1;
  if pc is null then return null; end if;
  select * into m from mm_owners where company_id = k.company_id and is_main and active limit 1;
  for o in select * from mm_owners where company_id = k.company_id and active and not is_main loop
    v_part := round(k.amount * coalesce((pc -> 'p' ->> o.id::text)::numeric, 0) / 100);
    if v_part > 0 then
      insert into mm_share_alloc (company_id, date, owner_id, amount, kind, kassa_id, pair_id, note)
      values (k.company_id, k.date, o.id, -v_part, 'shared_exp', k.id, v_pair, coalesce(k.description, '') || ' — ' || (pc -> 'p' ->> o.id::text) || '%');
      v_total := v_total + v_part;
    end if;
  end loop;
  if v_total > 0 then
    insert into mm_share_alloc (company_id, date, owner_id, amount, kind, kassa_id, pair_id, note)
    values (k.company_id, k.date, m.id, v_total, 'shared_exp', k.id, v_pair, coalesce(k.description, '') || ' — доли остальных');
  end if;
  return (select coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) from mm_share_alloc a where a.pair_id = v_pair);
end $$;

-- сторно в кассе отражает и разметку операции, и перенос долей по общему расходу
create or replace function mm_share_on_reversal()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.reverses_id is not null then
    insert into mm_share_alloc (company_id, date, owner_id, amount, kind, kassa_id, note)
    select a.company_id, new.date, a.owner_id, -a.amount, a.kind, new.id, 'сторно: ' || coalesce((select cancel_reason from kassa where id = new.reverses_id), '')
    from mm_share_alloc a where a.kassa_id = new.reverses_id and a.kind in ('kassa', 'shared_exp');
  end if;
  return new;
end $$;

revoke execute on function mm_share_doc_charge(uuid), mm_share_shared_expense(uuid) from public, anon;
grant execute on function mm_share_doc_charge(uuid), mm_share_shared_expense(uuid) to authenticated;
