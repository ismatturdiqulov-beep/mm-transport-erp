-- MM Transport — шаг 3б-2 апгрейда (2026-12-03): рейсы и ТО — деньги не стираются.
-- • Оплата клиента по рейсу: «Отменить» — встречная оплата с минусом в рейсе (видна в акте
--   клиента), запись кассы отменяется сторно. Связь касса ↔ оплата рейса теперь прямая
--   (kassa.trip_payment_id), 4 старые оплаты связаны по совпадению (рейс + сумма + дата).
-- • Расход рейса: удаляется из рейса (это «бумажка», журнал её хранит), а его деньги в кассе
--   отменяются сторно — одной операцией.
-- • ТО: при удалении записи ТО её оплата в кассе отменяется сторно; связь kassa → ТО теперь
--   ON DELETE SET NULL (раньше удаление ТО стирало и запись кассы каскадом).
-- • mm_cancel_kassa получает p_source ('trip' / 'maint'): так рейс и ТО отменяют свои записи
--   кассы, а из самой кассы они по-прежнему не отменяются (чтобы рейс/ТО не разошлись).

alter table trip_payments
  add column cancelled     boolean not null default false,
  add column cancel_reason text,
  add column reverses_id   uuid references trip_payments(id);
alter table kassa add column trip_payment_id uuid references trip_payments(id) on delete set null;

-- старые оплаты рейсов: связать с кассой (однозначное совпадение рейс + сумма + дата)
with m as (
  select k.id kid, p.id pid
  from kassa k join trip_payments p on p.trip_id = k.trip_id and p.amount = k.amount and p.date = k.date
  where k.type = 'trip_payment'
    and (select count(*) from trip_payments p2 where p2.trip_id = k.trip_id and p2.amount = k.amount and p2.date = k.date) = 1
    and (select count(*) from kassa k2 where k2.type = 'trip_payment' and k2.trip_id = k.trip_id and k2.amount = k.amount and k2.date = k.date) = 1
)
update kassa k set trip_payment_id = m.pid from m where k.id = m.kid;

alter table kassa drop constraint kassa_maintenance_id_fkey;
alter table kassa add constraint kassa_maintenance_id_fkey foreign key (maintenance_id) references maintenance(id) on delete set null;

drop function mm_cancel_kassa(uuid, text);
create function mm_cancel_kassa(p_id uuid, p_reason text, p_source text default null)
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
revoke execute on function mm_cancel_kassa(uuid, text, text) from public, anon;
grant execute on function mm_cancel_kassa(uuid, text, text) to authenticated;

-- Отмена оплаты клиента по рейсу
create or replace function mm_cancel_trip_payment(p_id uuid, p_reason text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  p trip_payments;
  pr trip_payments;
  v_kid uuid;
  v_out jsonb := jsonb_build_object('kassa', '[]'::jsonb, 'trip_payments', '[]'::jsonb);
  v_k jsonb;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Укажите причину отмены'; end if;
  select * into p from trip_payments where id = p_id for update;
  if not found then raise exception 'Оплата не найдена'; end if;
  if p.cancelled then raise exception 'Оплата уже отменена'; end if;
  if p.reverses_id is not null then raise exception 'Это сама отмена — её отменить нельзя'; end if;
  update trip_payments set cancelled = true, cancel_reason = p_reason where id = p.id;
  insert into trip_payments (trip_id, date, amount, method, note, leg_id, from_kontragent_id, currency, fx_rate, amount_orig, reverses_id)
  values (p.trip_id, (now() at time zone 'Asia/Tashkent')::date, -p.amount, p.method,
          '↩ Отмена оплаты от ' || to_char(p.date, 'DD.MM.YYYY') || ' — ' || p_reason,
          p.leg_id, p.from_kontragent_id, p.currency, p.fx_rate, -p.amount_orig, p.id)
  returning * into pr;
  v_out := jsonb_set(v_out, '{trip_payments}', jsonb_build_array(to_jsonb(pr), (select to_jsonb(x) from trip_payments x where x.id = p.id)));
  select id into v_kid from kassa where trip_payment_id = p.id and not cancelled limit 1;
  if v_kid is not null then
    v_k := mm_cancel_kassa(v_kid, p_reason, 'trip');
    v_out := jsonb_set(v_out, '{kassa}', v_k -> 'kassa');
  end if;
  return v_out;
end $$;
revoke execute on function mm_cancel_trip_payment(uuid, text) from public, anon;
grant execute on function mm_cancel_trip_payment(uuid, text) to authenticated;

-- Удаление расхода рейса: его деньги в кассе — сторно, сама строка расхода — удаляется
create or replace function mm_delete_trip_expense(p_id uuid, p_reason text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_kid uuid;
  v_out jsonb := jsonb_build_object('kassa', '[]'::jsonb);
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Укажите причину'; end if;
  if not exists (select 1 from trip_expenses where id = p_id) then raise exception 'Расход не найден'; end if;
  for v_kid in select id from kassa where trip_exp_id = p_id and not cancelled loop
    v_out := jsonb_set(v_out, '{kassa}', (v_out -> 'kassa') || (mm_cancel_kassa(v_kid, p_reason, 'trip') -> 'kassa'));
  end loop;
  delete from trip_expenses where id = p_id;
  return v_out;
end $$;
revoke execute on function mm_delete_trip_expense(uuid, text) from public, anon;
grant execute on function mm_delete_trip_expense(uuid, text) to authenticated;

-- Удаление записи ТО: её оплата в кассе — сторно, сама запись ТО — удаляется
create or replace function mm_delete_maintenance(p_id uuid, p_reason text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_kid uuid;
  v_out jsonb := jsonb_build_object('kassa', '[]'::jsonb);
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Укажите причину'; end if;
  if not exists (select 1 from maintenance where id = p_id) then raise exception 'Запись ТО не найдена'; end if;
  for v_kid in select id from kassa where maintenance_id = p_id and not cancelled loop
    v_out := jsonb_set(v_out, '{kassa}', (v_out -> 'kassa') || (mm_cancel_kassa(v_kid, p_reason, 'maint') -> 'kassa'));
  end loop;
  delete from maintenance where id = p_id;
  return v_out;
end $$;
revoke execute on function mm_delete_maintenance(uuid, text) from public, anon;
grant execute on function mm_delete_maintenance(uuid, text) to authenticated;
