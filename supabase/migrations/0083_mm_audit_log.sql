-- MM Transport — журнал изменений (2026-12-03, шаг 2 апгрейда, решение Исмата).
-- Каждое добавление / изменение / удаление в бизнес-таблицах автоматически пишется в
-- mm_audit_log: что было, что стало, кто и когда. ТОЛЬКО ДОБАВЛЯЕТ запись — ни одна
-- формула, ни один баланс не меняются.
-- Главное правило: журнал НИКОГДА не мешает основной записи. Ошибка внутри журнала
-- перехватывается (warning в логах базы), сама касса/начисление сохраняются как обычно.
-- При изменении пишем только изменившиеся поля (было → стало), а не всю строку.
-- fleet.ops (jsonb-копия истории операций ПС, растёт с каждой операцией и дублирует
-- finance) в журнал не пишем — иначе журнал раздувался бы, а смысла в нём нет.

create table mm_audit_log (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  company_id  uuid,
  user_id     uuid,          -- кто (auth.uid()); null — система / бот / сервис
  table_name  text not null,
  row_id      text,
  action      text not null check (action in ('insert', 'update', 'delete')),
  old_data    jsonb,         -- для update — только изменившиеся поля
  new_data    jsonb
);
create index mm_audit_log_company_at on mm_audit_log (company_id, at desc);
create index mm_audit_log_row on mm_audit_log (table_name, row_id);

alter table mm_audit_log enable row level security;
-- Видна только своя компания — те же правила, что у кассы (company_scoped). Писать в
-- журнал напрямую нельзя никому: только триггер (security definer). Менять и удалять
-- записи журнала нельзя.
create policy company_scoped_read on mm_audit_log for select to authenticated
  using (company_id = current_profile_company_id() and company_access_allowed(company_id));
create policy service_role_all on mm_audit_log for all to service_role using (true) with check (true);

-- tg_argv[0] — ключевой столбец строки (по умолчанию id); tg_argv[1..] — столбцы,
-- которые в журнал не пишем.
create or replace function mm_audit()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_row jsonb;
  v_key text := coalesce(nullif(tg_argv[0], ''), 'id');
  v_co uuid;
  v_o jsonb := '{}'::jsonb;
  v_n jsonb := '{}'::jsonb;
  k text;
  i int;
begin
  begin
    -- лишние столбцы — убрать
    if tg_nargs > 1 then
      for i in 1 .. tg_nargs - 1 loop
        v_old := v_old - tg_argv[i];
        v_new := v_new - tg_argv[i];
      end loop;
    end if;
    if tg_op = 'UPDATE' then
      for k in select jsonb_object_keys(v_new) loop
        if (v_new -> k) is distinct from (v_old -> k) then
          v_o := v_o || jsonb_build_object(k, v_old -> k);
          v_n := v_n || jsonb_build_object(k, v_new -> k);
        end if;
      end loop;
      if v_n = '{}'::jsonb then return new; end if;   -- по сути ничего не поменялось
      v_old := v_o; v_new := v_n;
    end if;
    v_row := coalesce(to_jsonb(new), to_jsonb(old));
    -- компания: своя у строки; у дочерних — через рейс / водителя; иначе — компания пользователя
    v_co := nullif(v_row ->> 'company_id', '')::uuid;
    if v_co is null and v_row ? 'trip_id' then
      select company_id into v_co from trips where id = (v_row ->> 'trip_id')::uuid;
    end if;
    if v_co is null and v_row ? 'person_id' then
      select company_id into v_co from people where id = (v_row ->> 'person_id')::uuid;
    end if;
    if v_co is null and tg_table_name = 'companies' then v_co := (v_row ->> 'id')::uuid; end if;
    if v_co is null then v_co := current_profile_company_id(); end if;
    insert into mm_audit_log (company_id, user_id, table_name, row_id, action, old_data, new_data)
    values (v_co, auth.uid(), tg_table_name, v_row ->> v_key, lower(tg_op), v_old, v_new);
  exception when others then
    raise warning 'mm_audit (%.%): %', tg_table_name, tg_op, sqlerrm;
  end;
  return coalesce(new, old);
end $$;
revoke execute on function mm_audit() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['kassa', 'finance', 'kontragenty', 'tirs', 'dozv', 'doz_planned', 'trips',
                           'trip_legs', 'trip_expenses', 'trip_payments', 'trip_surcharges', 'transport',
                           'people', 'person_docs', 'maintenance', 'waybills', 'poa', 'labor', 'kassa_wallets', 'companies'] loop
    execute format('create trigger mm_audit after insert or update or delete on %I for each row execute function mm_audit()', t);
  end loop;
  execute 'create trigger mm_audit after insert or update or delete on fleet for each row execute function mm_audit(''id'', ''ops'')';
  execute 'create trigger mm_audit after insert or update or delete on company_settings for each row execute function mm_audit(''company_id'')';
end $$;
