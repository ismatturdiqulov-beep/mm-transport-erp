-- Блок «Ангрен Каолин» — бронь наличных у контрагента (2026-12-10).
-- Перечислили контрагенту с Р/С, наличные ещё не получили (и точная сумма/валюта неизвестна).
--  • «Бронь» = перевод Р/С → кошелёк hold_uzs («Бронь — у контрагентов»), комиссия банка за поручение
--    списывается как обычно, один раз. Остаток Р/С сразу правильный, деньги не «висят» в кассе.
--  • «Получено» = перевод(ы) hold_uzs → касса сум и/или касса USD (курс — любой, курсовая разница к ЦБ
--    считается сама), удержание контрагента — потеря «комиссия третьих лиц». Можно получать частями.
--  • Части связаны с бронью полем hold_id; остаток брони = сумма брони − списанное по не отменённым частям.
--  • Отменить бронь можно только когда по ней не осталось не отменённых получений.
--  • В кошелёк hold_uzs деньги входят/выходят ТОЛЬКО через эти две функции (триггер ak_hold_guard).

alter table ak_wallets drop constraint ak_wallets_kind_check;
alter table ak_wallets add constraint ak_wallets_kind_check check (kind in ('bank', 'cash', 'hold'));

insert into ak_wallets (id, name, kind, currency, holder, sort_order)
values ('hold_uzs', 'Бронь — у контрагентов (ждём наличные)', 'hold', 'UZS', null, 6)
on conflict (id) do nothing;

alter table ak_movements add column hold_id uuid references ak_movements(id);
create index ak_movements_hold_idx on ak_movements (hold_id) where hold_id is not null;

create or replace function ak_hold_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare r ak_movements;
begin
  if new.kind = 'reversal' then
    select * into r from ak_movements where id = new.reverses_id;
    if r.to_wallet = 'hold_uzs' and r.hold_id is null and exists (
         select 1 from ak_movements c where c.hold_id = r.id
           and not exists (select 1 from ak_movements x where x.reverses_id = c.id)) then
      raise exception 'По этой брони уже записано получение — сначала отмените получение, потом бронь';
    end if;
    return new;
  end if;
  if (new.from_wallet = 'hold_uzs' or new.to_wallet = 'hold_uzs')
     and coalesce(current_setting('ak.hold_rpc', true), '') <> '1' then
    raise exception 'Кошелёк «Бронь» меняется только кнопками «Бронь» и «Получено»';
  end if;
  return new;
end $$;

create trigger ak_hold_guard before insert on ak_movements for each row execute function ak_hold_guard();

-- Остаток брони (сколько ещё ждём от контрагента), в сумах-минорах.
create or replace function ak_hold_remaining(p_hold uuid)
returns bigint
language sql stable
set search_path = public
as $$
  select h.amount_in_minor - coalesce((select sum(c.amount_out_minor) from ak_movements c
           where c.hold_id = h.id and not exists (select 1 from ak_movements x where x.reverses_id = c.id)), 0)
  from ak_movements h where h.id = p_hold
$$;

-- p: op_date, amount_out (сумма платёжки без комиссии банка), counterparty, note, bank_debit
create or replace function ak_hold_create(p jsonb)
returns uuid
language plpgsql security definer
set search_path = public
as $$
declare v_id uuid; v_amt bigint := nullif(p ->> 'amount_out', '')::bigint;
begin
  if not ak_is_owner() then raise exception 'Нет прав на запись движений'; end if;
  if v_amt is null or v_amt <= 0 then raise exception 'Укажите сумму перечисления'; end if;
  if coalesce(trim(p ->> 'counterparty'), '') = '' then raise exception 'Укажите контрагента'; end if;
  perform set_config('ak.hold_rpc', '1', true);
  v_id := ak_post_movement(jsonb_build_object('kind', 'transfer', 'op_date', p ->> 'op_date',
    'from_wallet', 'rs', 'to_wallet', 'hold_uzs', 'amount_in', v_amt, 'amount_out', v_amt,
    'counterparty', trim(p ->> 'counterparty'), 'note', p ->> 'note', 'bank_debit', coalesce((p ->> 'bank_debit')::boolean, false)));
  perform set_config('ak.hold_rpc', '', true);
  return v_id;
end $$;

-- p: op_date, note,
--    uzs_wallet, uzs_amount            — получено сумами (необязательно),
--    usd_wallet, usd_amount, usd_cost  — получено долларами и сколько сум брони за них ушло (необязательно),
--    loss_third, loss_delivery, loss_other — удержания (в сумах),
--    close — это всё: сумма частей + удержания должна равняться остатку брони.
create or replace function ak_hold_receive(p_hold uuid, p jsonb)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  h ak_movements;
  v_rest bigint;
  v_uzs bigint := coalesce(nullif(p ->> 'uzs_amount', '')::bigint, 0);
  v_usd bigint := coalesce(nullif(p ->> 'usd_amount', '')::bigint, 0);
  v_cost bigint := coalesce(nullif(p ->> 'usd_cost', '')::bigint, 0);
  v_l3 bigint := coalesce(nullif(p ->> 'loss_third', '')::bigint, 0);
  v_ld bigint := coalesce(nullif(p ->> 'loss_delivery', '')::bigint, 0);
  v_lo bigint := coalesce(nullif(p ->> 'loss_other', '')::bigint, 0);
  v_losses jsonb := '[]'::jsonb;
  v_total bigint;
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
  w ak_wallets;
  a uuid; b uuid;
begin
  if not ak_is_owner() then raise exception 'Нет прав на запись движений'; end if;
  select * into h from ak_movements where id = p_hold;
  if h.id is null or h.to_wallet <> 'hold_uzs' or h.hold_id is not null or h.kind <> 'transfer' then raise exception 'Бронь не найдена'; end if;
  if exists (select 1 from ak_movements x where x.reverses_id = h.id) then raise exception 'Бронь отменена'; end if;
  v_rest := ak_hold_remaining(h.id);
  if v_rest <= 0 then raise exception 'По этой брони всё уже получено'; end if;
  if v_uzs < 0 or v_usd < 0 or v_cost < 0 or v_l3 < 0 or v_ld < 0 or v_lo < 0 then raise exception 'Суммы не могут быть отрицательными'; end if;
  if v_uzs = 0 and v_usd = 0 then raise exception 'Укажите, сколько получено сумами и/или долларами'; end if;
  if (v_usd > 0) <> (v_cost > 0) then raise exception 'Для долларов укажите и сумму в долларах, и сколько сум за них ушло (или курс)'; end if;
  v_total := v_uzs + v_cost + v_l3 + v_ld + v_lo;
  if v_total > v_rest then
    raise exception 'Получено и удержано (%) больше, чем осталось по брони (%)', ak_fmt(v_total), ak_fmt(v_rest);
  end if;
  if coalesce((p ->> 'close')::boolean, false) and v_total <> v_rest then
    raise exception 'Не сходится с остатком брони: % ≠ %', ak_fmt(v_total), ak_fmt(v_rest);
  end if;
  if v_l3 > 0 then v_losses := v_losses || jsonb_build_object('kind', 'third_party_fee', 'amount', v_l3); end if;
  if v_ld > 0 then v_losses := v_losses || jsonb_build_object('kind', 'cash_delivery', 'amount', v_ld); end if;
  if v_lo > 0 then v_losses := v_losses || jsonb_build_object('kind', 'other', 'amount', v_lo); end if;
  v_note := concat_ws(' · ', 'Получено по брони от ' || to_char(h.op_date, 'DD.MM.YYYY'), v_note);

  perform set_config('ak.hold_rpc', '1', true);
  if v_uzs > 0 then
    select * into w from ak_wallets where id = p ->> 'uzs_wallet' and active;
    if w.id is null or w.kind <> 'cash' or w.currency <> 'UZS' then raise exception 'Выберите кассу сум'; end if;
    a := ak_post_movement(jsonb_build_object('kind', 'transfer', 'op_date', p ->> 'op_date', 'from_wallet', 'hold_uzs',
      'to_wallet', w.id, 'amount_in', v_uzs, 'counterparty', h.counterparty, 'note', v_note, 'losses', v_losses));
    update ak_movements set hold_id = h.id where id = a;
    v_losses := '[]'::jsonb;   -- удержания записаны на сумовую часть
  end if;
  if v_usd > 0 then
    select * into w from ak_wallets where id = p ->> 'usd_wallet' and active;
    if w.id is null or w.kind <> 'cash' or w.currency <> 'USD' then raise exception 'Выберите кассу USD'; end if;
    b := ak_post_movement(jsonb_build_object('kind', 'transfer', 'op_date', p ->> 'op_date', 'from_wallet', 'hold_uzs',
      'to_wallet', w.id, 'amount_in', v_usd, 'amount_out', v_cost + (case when v_uzs > 0 then 0 else v_l3 + v_ld + v_lo end),
      'counterparty', h.counterparty, 'note', v_note, 'losses', v_losses));
    update ak_movements set hold_id = h.id where id = b;
  end if;
  perform set_config('ak.hold_rpc', '', true);
  return jsonb_build_object('uzs_id', a, 'usd_id', b, 'rest', ak_hold_remaining(h.id));
end $$;

revoke execute on function ak_hold_create(jsonb), ak_hold_receive(uuid, jsonb), ak_hold_remaining(uuid) from public, anon;
grant execute on function ak_hold_create(jsonb), ak_hold_receive(uuid, jsonb), ak_hold_remaining(uuid) to authenticated;
