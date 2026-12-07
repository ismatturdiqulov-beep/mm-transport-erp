-- MM Transport — закрытие года (2026-12-07). Решения Исмата:
--   * 2026 год закрывается до 15.01.2027, дальше так же каждый год;
--   * после закрытия записи с датой закрытого года нельзя добавить, изменить или удалить —
--     ни с сайта, ни ботом (замок здесь, в базе). Можно только «Отменить»: встречная запись
--     встаёт сегодняшней датой (0084/0085/0086), итоги закрытого года не меняются;
--   * забытый расход закрытого года вносится датой следующего года с пометкой «за 2026»;
--   * закрывает и в крайнем случае открывает обратно только Исмат (company_admin);
--   * остатки на 31.12 (снимок) = входящий остаток следующего года.
-- Рейсы (trips/trip_legs) НЕ запираются: рейс, загруженный в декабре, живёт дальше в январе.
-- Запираются деньги по дате (касса, начисления, оплаты/расходы рейса, доплаты, ТО, доли)
-- и события документов ТИР/дозвол с датой закрытого года (сам документ живёт дальше).

create table mm_year_close (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  year          int not null check (year between 2020 and 2100),
  status        text not null check (status in ('closed', 'reopened')),
  snapshot      jsonb not null default '{}'::jsonb,   -- остатки, как их показал сайт (контрагенты, кошельки, ПС, документы)
  check_data    jsonb not null default '{}'::jsonb,   -- те же суммы, посчитанные базой, — для ночной проверки
  closed_at     timestamptz,
  closed_by     uuid,
  reopened_at   timestamptz,
  reopen_reason text,
  created_at    timestamptz not null default now(),
  unique (company_id, year)
);
alter table mm_year_close enable row level security;
-- читать — своя компания; писать — только функции ниже (security definer)
create policy company_read on mm_year_close for select to authenticated
  using (company_id = current_profile_company_id() and company_access_allowed(company_id));
create policy service_role_all on mm_year_close for all to service_role using (true) with check (true);
create trigger mm_audit after insert or update or delete on mm_year_close for each row execute function mm_audit();

-- по какую дату включительно у компании всё закрыто (null — ничего не закрыто)
create or replace function mm_locked_through(p_co uuid)
returns date language sql stable security definer set search_path = public as $$
  select max(make_date(year, 12, 31)) from mm_year_close where company_id = p_co and status = 'closed'
$$;
-- только для триггеров/функций ниже (сайт читает mm_year_close своей компании)
revoke execute on function mm_locked_through(uuid) from public, anon, authenticated;

create or replace function mm_lock_error(d date, l date) returns void language plpgsql as $$
begin
  raise exception 'Период по % закрыт (год %). Запись с датой % нельзя добавить, изменить или удалить — внесите её датой текущего года с пометкой «за %», или нажмите «Отменить».',
    to_char(l, 'DD.MM.YYYY'), extract(year from l), to_char(d, 'DD.MM.YYYY'), extract(year from l);
end $$;

-- Замок для денежных строк. TG_ARGV[0] = колонка даты, TG_ARGV[1] = через запятую колонки,
-- которые МОЖНО менять у строки закрытого периода (отмена, привязка к банку и т. п.),
-- TG_ARGV[2] = 'trip' — компания берётся через trip_id (у trip_* нет company_id).
create or replace function mm_lock_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_col   text := tg_argv[0];
  v_allow text[] := string_to_array(coalesce(nullif(tg_argv[1], ''), '-'), ',') || array['updated_at'];
  v_row   jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
  v_co    uuid;
  v_lock  date;
  v_old   date;
  v_new   date;
begin
  if tg_nargs > 2 and tg_argv[2] = 'trip' then
    select company_id into v_co from trips where id = (v_row->>'trip_id')::uuid;
  else
    v_co := (v_row->>'company_id')::uuid;
  end if;
  v_lock := mm_locked_through(v_co);
  if v_lock is null then return case when tg_op = 'DELETE' then old else new end; end if;

  if tg_op <> 'INSERT' then v_old := (to_jsonb(old)->>v_col)::date; end if;
  if tg_op <> 'DELETE' then v_new := (to_jsonb(new)->>v_col)::date; end if;

  if tg_op = 'INSERT' then
    if v_new <= v_lock then perform mm_lock_error(v_new, v_lock); end if;
    return new;
  elsif tg_op = 'DELETE' then
    if v_old <= v_lock then perform mm_lock_error(v_old, v_lock); end if;
    return old;
  end if;
  -- UPDATE
  if v_new <= v_lock and v_old is distinct from v_new then perform mm_lock_error(v_new, v_lock); end if;
  if v_old <= v_lock and (to_jsonb(old) - v_allow) is distinct from (to_jsonb(new) - v_allow) then
    perform mm_lock_error(v_old, v_lock);
  end if;
  return new;
end $$;

-- Замок для документов ТИР/дозвол: у документа несколько событий со своими датами.
-- TG_ARGV — группы 'колонка_даты:связанные,колонки'. Событие с датой закрытого периода
-- (и его связанные поля) менять нельзя; новое событие задним числом — тоже нельзя;
-- следующее событие (возврат, сдача) с датой нового года — можно.
create or replace function mm_lock_doc_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_row  jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
  v_lock date := mm_locked_through((v_row->>'company_id')::uuid);
  o      jsonb := case when tg_op = 'INSERT' then '{}'::jsonb else to_jsonb(old) end;
  n      jsonb := case when tg_op = 'DELETE' then '{}'::jsonb else to_jsonb(new) end;
  g      text;
  v_col  text;
  v_rel  text[];
  c      text;
  d_old  date;
  d_new  date;
begin
  if v_lock is null then return case when tg_op = 'DELETE' then old else new end; end if;
  foreach g in array tg_argv loop
    v_col := split_part(g, ':', 1);
    v_rel := string_to_array(nullif(split_part(g, ':', 2), ''), ',');
    d_old := (o->>v_col)::date;
    d_new := (n->>v_col)::date;
    if tg_op = 'DELETE' then
      if d_old <= v_lock then perform mm_lock_error(d_old, v_lock); end if;
      continue;
    end if;
    if d_new <= v_lock and d_old is distinct from d_new then perform mm_lock_error(d_new, v_lock); end if;
    if tg_op = 'UPDATE' and d_old <= v_lock then
      if d_old is distinct from d_new then perform mm_lock_error(d_old, v_lock); end if;
      foreach c in array coalesce(v_rel, array[]::text[]) loop
        if (o->c) is distinct from (n->c) then perform mm_lock_error(d_old, v_lock); end if;
      end loop;
    end if;
  end loop;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

create trigger mm_lock before insert or update or delete on kassa for each row
  execute function mm_lock_guard('date', 'cancelled,cancel_reason,cancelled_at,cancelled_by,bank_ref,source_id,maintenance_id,trip_payment_id');
create trigger mm_lock before insert or update or delete on finance for each row
  execute function mm_lock_guard('date', 'cancelled,cancel_reason');
create trigger mm_lock before insert or update or delete on trip_payments for each row
  execute function mm_lock_guard('date', 'cancelled,cancel_reason', 'trip');
create trigger mm_lock before insert or update or delete on trip_expenses for each row
  execute function mm_lock_guard('date', '', 'trip');
create trigger mm_lock before insert or update or delete on trip_surcharges for each row
  execute function mm_lock_guard('date', '', 'trip');
create trigger mm_lock before insert or update or delete on maintenance for each row
  execute function mm_lock_guard('date', 'status,next_date,next_planned_km,interval_km,downtime,note');
create trigger mm_lock before insert or update or delete on mm_share_alloc for each row
  execute function mm_lock_guard('date', '');
create trigger mm_lock before insert or update or delete on tirs for each row
  execute function mm_lock_doc_guard('received:num,type,buy_price,expires', 'transferred:person_id,person_name,plate,fleet_id',
                                     'returned_office:used,comp', 'returned_asmap:');
create trigger mm_lock before insert or update or delete on dozv for each row
  execute function mm_lock_doc_guard('received:num,country,kind,epermit,buy_price,expires', 'issued:person_id,person_name,plate,fleet_id',
                                     'returned_office:used,comp', 'returned_mt:', 'closed:');

-- Рейс с деньгами закрытого года удалить нельзя (иначе его оплаты/расходы ушли бы каскадом).
create or replace function mm_lock_trip_delete() returns trigger language plpgsql security definer set search_path = public as $$
declare v_lock date := mm_locked_through(old.company_id); d date;
begin
  if v_lock is null then return old; end if;
  select min(x) into d from (
    select min(date) x from trip_payments where trip_id = old.id union all
    select min(date) from trip_expenses where trip_id = old.id union all
    select min(date) from trip_surcharges where trip_id = old.id) s;
  if d <= v_lock then perform mm_lock_error(d, v_lock); end if;
  return old;
end $$;
create trigger mm_lock before delete on trips for each row execute function mm_lock_trip_delete();

-- Суммы, которые база сама считает на дату (для снимка и ночной проверки):
-- остаток каждого контрагента и каждого ПС по начислениям/оплатам, остаток каждого кошелька
-- (как kassaBalance на сайте: начальный + приходы − расходы).
create or replace function mm_year_check_data(p_co uuid, p_to date)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'to', p_to,
    'kontragent', coalesce((select jsonb_object_agg(kontragent_id, b) from (
        select kontragent_id, round(sum(case when type in ('payment', 'vacation') then coalesce(paid, 0) else -coalesce(amount, 0) end), 2) b
        from finance where company_id = p_co and kontragent_id is not null and date <= p_to group by 1) s), '{}'::jsonb),
    'fleet', coalesce((select jsonb_object_agg(fleet_id, b) from (
        select fleet_id, round(sum(case when type in ('payment', 'vacation') then coalesce(paid, 0) else -coalesce(amount, 0) end), 2) b
        from finance where company_id = p_co and fleet_id is not null and date <= p_to group by 1) s), '{}'::jsonb),
    'wallet', coalesce((select jsonb_object_agg(w.id, round(coalesce(w.initial_balance, 0) + coalesce(s.b, 0), 2))
        from kassa_wallets w left join (
          select wallet, sum(case when type in ('income', 'trip_payment') then amount when type in ('expense', 'payout') then -amount else 0 end) b
          from kassa where company_id = p_co and date <= p_to group by 1) s on s.wallet = w.id
        where w.company_id = p_co), '{}'::jsonb))
$$;
revoke execute on function mm_year_check_data(uuid, date) from public, anon, authenticated;

create or replace function mm_year_close(p_year int, p_snapshot jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_co   uuid := current_profile_company_id();
  v_role text;
  v_now  int := extract(year from (now() at time zone 'Asia/Tashkent'))::int;
  r      mm_year_close;
begin
  select role into v_role from profiles where id = auth.uid();
  if v_co is null or v_role is distinct from 'company_admin' then raise exception 'Закрыть год может только руководитель компании'; end if;
  if p_year >= v_now then raise exception 'Год % ещё не закончился', p_year; end if;
  if exists (select 1 from mm_year_close where company_id = v_co and year > p_year and status = 'closed') then
    raise exception 'Уже закрыт более поздний год';
  end if;
  select * into r from mm_year_close where company_id = v_co and year = p_year for update;
  if found and r.status = 'closed' then raise exception '% год уже закрыт', p_year; end if;
  insert into mm_year_close (company_id, year, status, snapshot, check_data, closed_at, closed_by)
  values (v_co, p_year, 'closed', coalesce(p_snapshot, '{}'::jsonb), mm_year_check_data(v_co, make_date(p_year, 12, 31)), now(), auth.uid())
  on conflict (company_id, year) do update set status = 'closed', snapshot = excluded.snapshot, check_data = excluded.check_data,
    closed_at = excluded.closed_at, closed_by = excluded.closed_by
  returning * into r;
  return to_jsonb(r);
end $$;

-- Открыть обратно — крайний случай: только последний закрытый год, только с причиной
-- (видно в «Журнале изменений»). После исправления год закрывается заново (новый снимок).
create or replace function mm_year_reopen(p_year int, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_co   uuid := current_profile_company_id();
  v_role text;
  r      mm_year_close;
begin
  select role into v_role from profiles where id = auth.uid();
  if v_co is null or v_role is distinct from 'company_admin' then raise exception 'Открыть год может только руководитель компании'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Укажите причину'; end if;
  select * into r from mm_year_close where company_id = v_co and year = p_year for update;
  if not found or r.status <> 'closed' then raise exception '% год не закрыт', p_year; end if;
  if exists (select 1 from mm_year_close where company_id = v_co and year > p_year and status = 'closed') then
    raise exception 'Сначала откройте более поздний год';
  end if;
  update mm_year_close set status = 'reopened', reopened_at = now(), reopen_reason = btrim(p_reason) where id = r.id returning * into r;
  return to_jsonb(r);
end $$;

-- Ночная проверка: совпадают ли суммы закрытых годов со снимком (для бота/cron и сайта).
create or replace function mm_year_verify(p_co uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  r     mm_year_close;
  fresh jsonb;
  diffs jsonb := '[]'::jsonb;
  sec   text;
  k     text;
  a     numeric;
  b     numeric;
begin
  -- пользователь сайта видит только свою компанию (cron/бот — service_role, auth.uid() пуст)
  if auth.uid() is not null and p_co is distinct from current_profile_company_id() then raise exception 'Нет доступа'; end if;
  for r in select * from mm_year_close where company_id = p_co and status = 'closed' order by year loop
    fresh := mm_year_check_data(p_co, make_date(r.year, 12, 31));
    foreach sec in array array['kontragent', 'fleet', 'wallet'] loop
      for k in select jsonb_object_keys(coalesce(r.check_data->sec, '{}'::jsonb) || coalesce(fresh->sec, '{}'::jsonb)) loop
        a := coalesce((r.check_data->sec->>k)::numeric, 0);
        b := coalesce((fresh->sec->>k)::numeric, 0);
        if abs(a - b) >= 0.01 then
          diffs := diffs || jsonb_build_object('year', r.year, 'section', sec, 'id', k, 'was', a, 'now', b);
        end if;
      end loop;
    end loop;
  end loop;
  return diffs;
end $$;
revoke execute on function mm_year_verify(uuid) from public, anon;
grant execute on function mm_year_verify(uuid) to authenticated, service_role;

revoke execute on function mm_year_close(int, jsonb), mm_year_reopen(int, text) from public, anon;
grant execute on function mm_year_close(int, jsonb), mm_year_reopen(int, text) to authenticated;
