-- Блок «Ангрен Каолин» — миграция 29 (2026-12-01): безопасные корректировки стартовых остатков.
-- Просьба Исмата: остатки на старт посчитаны не на 100%, если потом всплывёт забытая операция
-- до даты старта — нужно поправить безопасно.
--  • Зафиксированные строки остатков по-прежнему не меняются.
--  • Поверх них можно ДОБАВИТЬ строку-корректировку (± сумма, дата, обязательная причина) —
--    без разблокировки. Итог остатка = исходная строка + все корректировки. Исходные цифры и
--    история видны всегда; корректировку нельзя изменить, только отменить (в архив) с причиной.
--  • Операции (заявки, платежи, расходы, удержания, корректировки сверки) с датой НА ИЛИ ДО
--    даты стартовых остатков при зафиксированных остатках запрещены: всё, что было до старта,
--    вносится только корректировкой остатка — иначе прибыль за дни до старта посчиталась бы дважды.

alter table ak_opening_balances
  add column is_correction boolean not null default false,
  add column corr_date date;

-- кошелёк: исходный остаток ≥ 0, корректировка может быть и минусом
alter table ak_opening_balances drop constraint ak_opening_balances_check3;
alter table ak_opening_balances add constraint ak_opening_wallet_nonneg
  check (kind <> 'wallet' or amount_minor >= 0 or is_correction);
alter table ak_opening_balances add constraint ak_opening_correction_reason
  check (not is_correction or (corr_date is not null and length(btrim(coalesce(note, ''))) > 0));

create or replace function ak_opening_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce((select (value ->> 'locked')::boolean from ak_settings where key = 'opening'), false) then
    -- новая корректировка — можно
    if tg_op = 'INSERT' and new.is_correction then return new; end if;
    -- отмена корректировки (только флаг archived false → true) — можно
    if tg_op = 'UPDATE' and old.is_correction and not old.archived and new.archived
       and (to_jsonb(old) - 'archived' - 'updated_at' - 'updated_by') = (to_jsonb(new) - 'archived' - 'updated_at' - 'updated_by') then
      return new;
    end if;
    raise exception 'Стартовые остатки зафиксированы — изменения запрещены. Исправление вносится корректировкой.';
  end if;
  return new;
end $$;

-- Даты до старта закрыты, пока остатки зафиксированы.
create or replace function ak_lock_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare d_new date; d_old date; v_open jsonb;
begin
  if tg_table_name = 'ak_requests' then
    d_new := new.loading_date; d_old := case when tg_op = 'UPDATE' then old.loading_date end;
  elsif tg_table_name = 'ak_trips' then
    d_new := (select loading_date from ak_requests where id = new.request_id);
    d_old := case when tg_op = 'UPDATE' then (select loading_date from ak_requests where id = old.request_id) end;
  elsif tg_table_name = 'ak_movements' then
    if tg_op = 'UPDATE' then return new; end if;            -- подтверждение получения «в пути» — можно
    if new.kind = 'reversal' then return new; end if;        -- отмена пишется сегодняшним днём
    d_new := new.op_date;
  elsif tg_table_name = 'ak_expenses' then
    -- отметку «есть документы» можно ставить и в закрытом периоде
    if tg_op = 'UPDATE' and (to_jsonb(old) - 'docs_confirmed' - 'updated_at' - 'updated_by')
                          = (to_jsonb(new) - 'docs_confirmed' - 'updated_at' - 'updated_by') then
      return new;
    end if;
    d_new := new.exp_date; d_old := case when tg_op = 'UPDATE' then old.exp_date end;
  elsif tg_table_name = 'ak_trip_deductions' then
    d_new := new.ded_date; d_old := case when tg_op = 'UPDATE' then old.ded_date end;
  elsif tg_table_name = 'ak_factory_adjustments' then
    d_new := new.adj_date; d_old := case when tg_op = 'UPDATE' then old.adj_date end;
  elsif tg_table_name = 'ak_expense_requests' then
    d_new := (select exp_date from ak_expenses where id = new.expense_id);
  end if;
  select value into v_open from ak_settings where key = 'opening';
  if coalesce((v_open ->> 'locked')::boolean, false) and (v_open ->> 'as_of') is not null
     and d_new <= (v_open ->> 'as_of')::date then
    raise exception 'Дата % — на или до даты стартовых остатков (%). Всё, что было до старта, вносится корректировкой стартового остатка.',
      to_char(d_new, 'DD.MM.YYYY'), to_char((v_open ->> 'as_of')::date, 'DD.MM.YYYY');
  end if;
  if ak_is_locked(d_new) then perform ak_lock_error(d_new); end if;
  if ak_is_locked(d_old) then perform ak_lock_error(d_old); end if;
  return new;
end $$;
