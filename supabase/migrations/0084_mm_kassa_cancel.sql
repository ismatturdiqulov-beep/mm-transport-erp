-- MM Transport — шаг 3а апгрейда (2026-12-03, решения Исмата): в кассе «Отменить»
-- вместо удаления. Запись не стирается: помечается «отменена» (причина, кто, когда), и
-- рядом создаётся ВСТРЕЧНАЯ запись (сторно) на ту же сумму в обратную сторону — остатки
-- сходятся сами (+X и −X), формулы кассы не меняются.
-- Всё делает одна серверная функция mm_cancel_kassa — либо всё, либо ничего.
-- Связи:
--  • перевод между кошельками — отменяются обе половины (связь pair_id);
--  • запись с начислением/оплатой контрагента (finance_id) — встречная строка и в finance
--    (акт сверки показывает обе — решение Исмата «А»), баланс ПС пересчитывается;
--  • аванс водителю по рейсу — уменьшается trips.advance_paid;
--  • оплата/расход рейса, зарплата/возврат при завершении рейса, оплата ТО — из кассы
--    НЕ отменяются (шаг 3б: через карточку рейса / ТО), функция откажет с пояснением.
-- Права: security invoker — работают обычные правила доступа (только своя компания).

alter table kassa
  add column cancelled     boolean not null default false,
  add column cancel_reason text,
  add column cancelled_at  timestamptz,
  add column cancelled_by  uuid,
  add column reverses_id   uuid references kassa(id),
  add column pair_id       uuid;
alter table finance
  add column cancelled     boolean not null default false,
  add column cancel_reason text,
  add column reverses_id   uuid references finance(id);

-- существующие переводы: связать половины в пары (расход и приход созданы в одну секунду)
with p as (
  select o.id oid, i.id iid, gen_random_uuid() pid
  from kassa o join kassa i on i.company_id = o.company_id and i.category = 'transfer' and i.type = 'income'
    and i.date = o.date and i.amount = o.amount and i.wallet <> o.wallet
    and abs(extract(epoch from i.created_at - o.created_at)) < 5
  where o.category = 'transfer' and o.type = 'expense'
)
update kassa k set pair_id = p.pid from p where k.id in (p.oid, p.iid);

create or replace function mm_cancel_kassa(p_id uuid, p_reason text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  k kassa;
  part kassa;
  f finance;
  fr finance;
  fl fleet;
  v_rev kassa;
  v_out jsonb := jsonb_build_object('kassa', '[]'::jsonb, 'finance', '[]'::jsonb, 'fleet', '[]'::jsonb, 'trips', '[]'::jsonb);
  v_delta numeric;
  v_desc text;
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

  -- 1) касса: сама запись (+ вторая половина перевода)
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

  -- 2) начисление / оплата контрагента: встречная строка в finance + баланс ПС
  if k.finance_id is not null then
    select * into f from finance where id = k.finance_id for update;
    if found and not f.cancelled then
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
    end if;
  end if;

  -- 3) аванс водителю по рейсу
  if k.type = 'payout' and k.trip_id is not null then
    update trips set advance_paid = greatest(0, coalesce(advance_paid, 0) - k.amount) where id = k.trip_id;
    v_out := jsonb_set(v_out, '{trips}', (v_out -> 'trips') || (select jsonb_build_object('id', t.id, 'advance_paid', t.advance_paid) from trips t where t.id = k.trip_id));
  end if;

  return v_out;
end $$;
revoke execute on function mm_cancel_kassa(uuid, text) from public, anon;
grant execute on function mm_cancel_kassa(uuid, text) to authenticated;
