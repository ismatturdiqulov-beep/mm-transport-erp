-- MM Transport — шаг 3б-1 апгрейда (2026-12-03): «Отменить» вместо удаления для
-- начислений/оплат контрагентов (история ПС 🗑, откат передачи ТИР/дозвола).
-- • mm_reverse_finance — общая логика: строка помечается отменённой, встречная строка
--   (category='reversal') гасит её в акте сверки, баланс ПС и его ops пересчитываются.
--   Её же теперь использует mm_cancel_kassa (поведение кассы не меняется).
-- • mm_cancel_finance — отмена из интерфейса: если к строке привязана запись кассы,
--   отменяется через mm_cancel_kassa (деньги тоже возвращаются в кошелёк); начисления
--   за ТИР/дозвол — только через «Откатить передачу» (p_from_doc = true), иначе документ
--   остался бы числиться выданным.
-- Права: security invoker — обычные правила доступа (своя компания). Всё атомарно.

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
  v_out jsonb := jsonb_build_object('finance', '[]'::jsonb, 'fleet', '[]'::jsonb);
begin
  select * into f from finance where id = p_id for update;
  if not found or f.cancelled then return v_out; end if;
  if f.category = 'reversal' then raise exception 'Это сама отмена — её отменить нельзя'; end if;
  update finance set cancelled = true, cancel_reason = p_reason where id = f.id;
  v_desc := '↩ Отмена: ' || coalesce(f.description, '') || ' — ' || p_reason;
  if f.type = 'charge' then      -- было начисление → встречная «оплата»
    insert into finance (company_id, date, fleet_id, kontragent_id, person_name, type, category, description, amount, paid, wallet, reverses_id)
    values (f.company_id, (now() at time zone 'Asia/Tashkent')::date, f.fleet_id, f.kontragent_id, f.person_name, 'payment', 'reversal', v_desc, 0, f.amount, f.wallet, f.id)
    returning * into fr;
    v_delta := f.amount;
  else                           -- была оплата/отпуск → встречное «начисление»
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
  return v_out;
end $$;

-- касса: та же логика, что в 0084, но часть «акт сверки + ПС» — через mm_reverse_finance
create or replace function mm_cancel_kassa(p_id uuid, p_reason text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  k kassa;
  part kassa;
  v_rev kassa;
  v_fin jsonb;
  v_out jsonb := jsonb_build_object('kassa', '[]'::jsonb, 'finance', '[]'::jsonb, 'fleet', '[]'::jsonb, 'trips', '[]'::jsonb);
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Укажите причину отмены'; end if;
  select * into k from kassa where id = p_id for update;
  if not found then raise exception 'Запись не найдена'; end if;
  if k.cancelled then raise exception 'Запись уже отменена'; end if;
  if k.category = 'reversal' then raise exception 'Это сама отмена — её отменить нельзя. Если отменили по ошибке, внесите запись заново'; end if;
  if k.maintenance_id is not null then raise exception 'Это оплата ТО — отмените её через карточку ТО'; end if;
  if k.trip_exp_id is not null or k.type = 'trip_payment' or k.category in ('trip_exp', 'trip_payment', 'salary', 'cash_return') and k.trip_id is not null then
    raise exception 'Запись связана с рейсом — отмените её через карточку рейса';
  end if;

  for part in select * from kassa where id = k.id or (k.pair_id is not null and pair_id = k.pair_id and id <> k.id and not cancelled) loop
    update kassa set cancelled = true, cancel_reason = p_reason, cancelled_at = now(), cancelled_by = auth.uid() where id = part.id;
    insert into kassa (company_id, wallet, type, date, category, from_name, to_name, description, amount, reverses_id, pair_id)
    values (part.company_id, part.wallet,
            case when part.type in ('income', 'trip_payment') then 'expense' else 'income' end,
            (now() at time zone 'Asia/Tashkent')::date, 'reversal', part.to_name, part.from_name,
            '↩ Отмена: ' || coalesce(part.description, '') || ' — ' || p_reason, part.amount, part.id, null)
    returning * into v_rev;
    v_out := jsonb_set(v_out, '{kassa}', (v_out -> 'kassa') || to_jsonb(v_rev));
    v_out := jsonb_set(v_out, '{kassa}', (v_out -> 'kassa') || (select to_jsonb(x) from kassa x where x.id = part.id));
  end loop;

  if k.finance_id is not null then
    v_fin := mm_reverse_finance(k.finance_id, p_reason);
    v_out := jsonb_set(v_out, '{finance}', v_fin -> 'finance');
    v_out := jsonb_set(v_out, '{fleet}', v_fin -> 'fleet');
  end if;

  if k.type = 'payout' and k.trip_id is not null then
    update trips set advance_paid = greatest(0, coalesce(advance_paid, 0) - k.amount) where id = k.trip_id;
    v_out := jsonb_set(v_out, '{trips}', (v_out -> 'trips') || (select jsonb_build_object('id', t.id, 'advance_paid', t.advance_paid) from trips t where t.id = k.trip_id));
  end if;
  return v_out;
end $$;

create or replace function mm_cancel_finance(p_id uuid, p_reason text, p_from_doc boolean default false)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  f finance;
  v_kid uuid;
  v_out jsonb;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Укажите причину отмены'; end if;
  select * into f from finance where id = p_id;
  if not found then raise exception 'Запись не найдена'; end if;
  if f.cancelled then raise exception 'Запись уже отменена'; end if;
  if f.category = 'reversal' then raise exception 'Это сама отмена — её отменить нельзя. Если отменили по ошибке, внесите запись заново'; end if;
  if not p_from_doc and f.category in ('tir', 'dozv') and f.type = 'charge' then
    raise exception 'Начисление за ТИР/дозвол отменяется через «Откатить передачу» в разделе ТИР/Дозволы';
  end if;
  -- к строке привязана запись кассы → отменяем через кассу (деньги вернутся в кошелёк)
  select id into v_kid from kassa where finance_id = f.id and not cancelled limit 1;
  if v_kid is not null then
    return mm_cancel_kassa(v_kid, p_reason);
  end if;
  v_out := mm_reverse_finance(f.id, p_reason);
  return jsonb_build_object('kassa', '[]'::jsonb, 'finance', v_out -> 'finance', 'fleet', v_out -> 'fleet', 'trips', '[]'::jsonb);
end $$;

revoke execute on function mm_reverse_finance(uuid, text) from public, anon;
grant execute on function mm_reverse_finance(uuid, text) to authenticated;
revoke execute on function mm_cancel_finance(uuid, text, boolean) from public, anon;
grant execute on function mm_cancel_finance(uuid, text, boolean) to authenticated;
