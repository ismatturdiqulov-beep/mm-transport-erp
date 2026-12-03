-- MM Transport — шаг 5г апгрейда (2026-12-03): «пачки» — из какого прихода был расход.
-- Каждый приход (income / оплата рейса / приход по обмену) — «пачка». Расход может указать
-- source_id — из какой пачки он сделан; остаток пачки = сумма прихода − её неотменённые
-- расходы. Не указано — значит «источник не указан» (решение Исмата: без автоподстановки).
-- Это подсказка для памяти: для всех расчётов важен только общий остаток кошелька.
-- Защита: расход из пачки — того же кошелька и не больше её остатка (триггер).

alter table kassa add column source_id uuid references kassa(id) on delete set null;

create or replace function mm_kassa_source_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare s kassa; v_left numeric;
begin
  if new.source_id is null or new.cancelled then return new; end if;
  if tg_op = 'UPDATE' and old.source_id is not distinct from new.source_id and old.amount = new.amount then return new; end if;
  select * into s from kassa where id = new.source_id;
  if not found or s.cancelled or s.type not in ('income', 'trip_payment') or s.category = 'reversal' then raise exception 'Источник не найден или отменён'; end if;
  if s.wallet <> new.wallet or s.company_id <> new.company_id then raise exception 'Расход и источник — из разных кошельков'; end if;
  select s.amount - coalesce(sum(amount), 0) into v_left from kassa where source_id = s.id and not cancelled and id <> new.id;
  if new.amount > v_left then raise exception 'В этой пачке осталось только % — укажите меньшую сумму или другой источник', v_left; end if;
  return new;
end $$;

create trigger mm_kassa_source_guard before insert or update on kassa
  for each row execute function mm_kassa_source_guard();

-- отмена прихода-пачки отвязывает её расходы (иначе остаток «ушёл бы в минус»)
create or replace function mm_cancel_kassa(p_id uuid, p_reason text, p_source text default null)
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
  if k.maintenance_id is not null and p_source is distinct from 'maint' then raise exception 'Это оплата ТО — отмените её через карточку ТО'; end if;
  if (k.trip_exp_id is not null or k.type = 'trip_payment' or k.category in ('trip_exp', 'trip_payment', 'salary', 'cash_return') and k.trip_id is not null)
     and p_source is distinct from 'trip' then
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
    -- отменили приход-«пачку»: её расходы становятся «источник не указан» (шаг 5г)
    update kassa set source_id = null where source_id = part.id and id <> part.id;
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

