-- MM Transport — подтверждение НДС за месяц и перевод между долями (2026-12-05).
-- Бухгалтер сдаёт отчёт НДС 20-го числа следующего месяца → Исмат загружает реестр, размечает,
-- нажимает «Подтвердить»: НДС каждого собственника (кроме Исмата) к уплате переходит из его доли
-- на Р/С в долю Исмата (платёжку обычно платит Исмат). Минус не возвращается — остаётся зачётом
-- на следующие месяцы (считается на сайте при сохранении, лежит в totals).
-- Правила: только месяцы с начала долей (shares.start); все счёт-фактуры размечены; месяцы
-- подтверждаются по порядку; отменить можно только последний подтверждённый — встречными
-- движениями, ничего не удаляется.

alter table mm_share_alloc drop constraint mm_share_alloc_kind_check;
alter table mm_share_alloc add constraint mm_share_alloc_kind_check
  check (kind in ('opening', 'kassa', 'transfer', 'dozv', 'tir', 'shared_exp', 'correction', 'vat'));

alter table mm_vat_months
  add column pair_id uuid,
  add column confirmed_at timestamptz;

-- статус меняется только через функции ниже (они ставят флаг на время своей транзакции),
-- чтобы «подтверждён» всегда означал «деньги между долями переведены»
create or replace function mm_vat_month_guard() returns trigger language plpgsql as $$
declare v_rpc boolean := coalesce(current_setting('mm.vat_rpc', true), '') = '1';
begin
  if tg_op = 'INSERT' then
    if new.status = 'confirmed' then raise exception 'Новый месяц сохраняется черновиком'; end if;
    return new;
  end if;
  if old.status = 'confirmed' and not v_rpc then
    raise exception 'НДС за % уже подтверждён — изменить нельзя', old.month;
  end if;
  if tg_op = 'UPDATE' and old.status is distinct from new.status and not v_rpc then
    raise exception 'Подтверждать и отменять НДС за месяц можно только кнопками на сайте';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists mm_vat_month_guard on mm_vat_months;
create trigger mm_vat_month_guard before insert or update or delete on mm_vat_months
  for each row execute function mm_vat_month_guard();

create or replace function mm_vat_confirm(p_month text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_co    uuid := current_profile_company_id();
  m       mm_vat_months;
  v_start text;
  v_main  uuid;
  v_pair  uuid := gen_random_uuid();
  r       record;
begin
  select * into m from mm_vat_months where company_id = v_co and month = p_month for update;
  if not found then raise exception 'НДС за % не сохранён', p_month; end if;
  if m.status = 'confirmed' then raise exception 'НДС за % уже подтверждён', p_month; end if;

  select left(coalesce(shares->>'start', '2027-01-01'), 7) into v_start from company_settings where company_id = v_co;
  if p_month < v_start then
    raise exception 'Доли начинаются с %, за % — только тренировка', v_start, p_month;
  end if;
  if exists (select 1 from jsonb_array_elements(m.rows) x where coalesce(x->>'assign', '') = '') then
    raise exception 'Не все счёт-фактуры размечены';
  end if;
  if exists (select 1 from mm_vat_months where company_id = v_co and month < p_month and month >= v_start and status = 'draft') then
    raise exception 'Сначала подтвердите более ранний месяц';
  end if;
  if exists (select 1 from mm_vat_months where company_id = v_co and month > p_month and status = 'confirmed') then
    raise exception 'Уже подтверждён более поздний месяц';
  end if;

  select id into v_main from mm_owners where company_id = v_co and is_main limit 1;
  if v_main is null then raise exception 'Не найден главный собственник'; end if;

  for r in
    select e.key::uuid as owner_id, round(coalesce((e.value->>'pay')::numeric, 0)) as pay, o.name
    from jsonb_each(m.totals) e join mm_owners o on o.id = e.key::uuid and o.company_id = v_co
    where e.key::uuid <> v_main
  loop
    if r.pay > 0 then
      insert into mm_share_alloc (company_id, date, owner_id, amount, kind, pair_id, note) values
        (v_co, current_date, r.owner_id, -r.pay, 'vat', v_pair, 'НДС за ' || p_month),
        (v_co, current_date, v_main, r.pay, 'vat', v_pair, 'НДС за ' || p_month || ' — от ' || r.name);
    end if;
  end loop;

  perform set_config('mm.vat_rpc', '1', true);
  update mm_vat_months set status = 'confirmed', pair_id = v_pair, confirmed_at = now(), updated_at = now() where id = m.id;
  perform set_config('mm.vat_rpc', '', true);

  return jsonb_build_object(
    'month', (select to_jsonb(x) from mm_vat_months x where x.id = m.id),
    'alloc', coalesce((select jsonb_agg(to_jsonb(a)) from mm_share_alloc a where a.pair_id = v_pair), '[]'::jsonb));
end $$;

create or replace function mm_vat_unconfirm(p_month text, p_reason text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_co   uuid := current_profile_company_id();
  m      mm_vat_months;
  v_pair uuid := gen_random_uuid();
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Укажите причину отмены'; end if;
  select * into m from mm_vat_months where company_id = v_co and month = p_month for update;
  if not found or m.status <> 'confirmed' then raise exception 'НДС за % не подтверждён', p_month; end if;
  if exists (select 1 from mm_vat_months where company_id = v_co and month > p_month and status = 'confirmed') then
    raise exception 'Сначала отмените более поздний подтверждённый месяц';
  end if;

  -- встречные движения: ничего не удаляем
  insert into mm_share_alloc (company_id, date, owner_id, amount, kind, pair_id, note)
  select v_co, current_date, a.owner_id, -a.amount, 'vat', v_pair, 'отмена: НДС за ' || p_month || ' — ' || btrim(p_reason)
  from mm_share_alloc a where a.pair_id = m.pair_id and a.company_id = v_co;

  perform set_config('mm.vat_rpc', '1', true);
  update mm_vat_months set status = 'draft', pair_id = null, confirmed_at = null, updated_at = now() where id = m.id;
  perform set_config('mm.vat_rpc', '', true);

  return jsonb_build_object(
    'month', (select to_jsonb(x) from mm_vat_months x where x.id = m.id),
    'alloc', coalesce((select jsonb_agg(to_jsonb(a)) from mm_share_alloc a where a.pair_id = v_pair), '[]'::jsonb));
end $$;

revoke execute on function mm_vat_confirm(text), mm_vat_unconfirm(text, text) from public, anon;
grant execute on function mm_vat_confirm(text), mm_vat_unconfirm(text, text) to authenticated;
