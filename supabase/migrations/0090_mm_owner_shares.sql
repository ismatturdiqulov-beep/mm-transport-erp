-- MM Transport — шаг 6а апгрейда (2026-12-03): доли собственников на расчётном счёте.
-- Р/С MM один, а деньги на нём — трёх собственников (Исмат, Ишмуратов, Ниязов). Это
-- ОТДЕЛЬНЫЙ слой поверх кассы: касса, акты сверки и уведомления не меняются.
-- • mm_owners — собственники (связь с карточкой контрагента — чьи машины, по
--   «ответственному лицу» транспорта). is_main — Исмат (его наличные, МИНТРАНС/AIRCUZ).
-- • mm_share_alloc — движения долей (сумма со знаком: + доля растёт, − уменьшается):
--   opening — стартовая доля; kassa — разметка операции Р/С «чьи деньги» (можно на части);
--   transfer — передача между долями (две строки, pair_id); dozv/tir/shared_exp — автоматика
--   (шаг 6в); correction — корректировка с причиной.
-- • Доля собственника = сумма его движений. Неразобрано = операции Р/С (с даты старта),
--   у которых сумма разметки не равна сумме операции.
-- • Отмена записи кассы (сторно): встречная запись автоматически размечается так же, с
--   обратным знаком — доли сходятся сами.
-- • kassa.bank_ref — номер документа банка (для будущей сверки с выпиской/API: один
--   документ банка никогда не попадёт в кассу дважды — решение Исмата 2026-12-03).
-- • Настройки (company_settings.shares): {start, locked, wallets, pcts:[{from, p:{owner_id:%}}]}.

create table mm_owners (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references companies(id),
  name          text not null,
  kontragent_id uuid references kontragenty(id),
  is_main       boolean not null default false,
  sort_order    int not null default 0,
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);

create table mm_share_alloc (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies(id),
  date        date not null,
  owner_id    uuid not null references mm_owners(id),
  amount      numeric not null check (amount <> 0),
  kind        text not null check (kind in ('opening', 'kassa', 'transfer', 'dozv', 'tir', 'shared_exp', 'correction')),
  kassa_id    uuid references kassa(id) on delete set null,
  finance_id  uuid references finance(id) on delete set null,
  pair_id     uuid,
  note        text,
  created_at  timestamptz not null default now(),
  created_by  uuid default auth.uid()
);
create index mm_share_alloc_kassa on mm_share_alloc (kassa_id);
create index mm_share_alloc_owner on mm_share_alloc (company_id, owner_id, date);

alter table company_settings add column shares jsonb not null default '{}'::jsonb;
alter table kassa add column bank_ref text;
create unique index kassa_bank_ref_uniq on kassa (company_id, bank_ref) where bank_ref is not null;

-- доступ: только своя компания (как у кассы)
alter table mm_owners enable row level security;
alter table mm_share_alloc enable row level security;
create policy company_scoped on mm_owners for all to authenticated
  using (company_id = current_profile_company_id() and company_access_allowed(company_id))
  with check (company_id = current_profile_company_id() and company_access_allowed(company_id));
create policy company_scoped on mm_share_alloc for all to authenticated
  using (company_id = current_profile_company_id() and company_access_allowed(company_id))
  with check (company_id = current_profile_company_id() and company_access_allowed(company_id));
create policy service_role_all on mm_owners for all to service_role using (true) with check (true);
create policy service_role_all on mm_share_alloc for all to service_role using (true) with check (true);

-- журнал изменений
create trigger mm_audit after insert or update or delete on mm_owners for each row execute function mm_audit();
create trigger mm_audit after insert or update or delete on mm_share_alloc for each row execute function mm_audit();

-- сторно в кассе → такая же разметка с обратным знаком
create or replace function mm_share_on_reversal()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.reverses_id is not null then
    insert into mm_share_alloc (company_id, date, owner_id, amount, kind, kassa_id, note)
    select a.company_id, new.date, a.owner_id, -a.amount, 'kassa', new.id, 'сторно: ' || coalesce(new.cancel_reason, '')
    from mm_share_alloc a where a.kassa_id = new.reverses_id and a.kind = 'kassa';
  end if;
  return new;
end $$;
create trigger mm_share_on_reversal after insert on kassa for each row execute function mm_share_on_reversal();

-- Разметить операцию Р/С «чьи деньги» (целиком или на части). Сумма частей обязана быть
-- равна операции (приход +, расход −). Повторная разметка заменяет прежнюю.
create or replace function mm_share_assign(p_kassa_id uuid, p_parts jsonb)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  k kassa;
  v_signed numeric;
  v_sum numeric := 0;
  p jsonb;
begin
  select * into k from kassa where id = p_kassa_id;
  if not found then raise exception 'Операция не найдена'; end if;
  if k.category = 'reversal' then raise exception 'Встречная запись (сторно) размечается автоматически'; end if;
  v_signed := case when k.type in ('income', 'trip_payment') then k.amount else -k.amount end;
  for p in select * from jsonb_array_elements(p_parts) loop
    if not exists (select 1 from mm_owners where id = (p ->> 'owner_id')::uuid and company_id = k.company_id) then
      raise exception 'Собственник не найден';
    end if;
    v_sum := v_sum + (p ->> 'amount')::numeric;
  end loop;
  if round(v_sum, 2) <> round(v_signed, 2) then
    raise exception 'Сумма частей (%) не равна сумме операции (%)', v_sum, v_signed;
  end if;
  delete from mm_share_alloc where kassa_id = k.id and kind = 'kassa';
  insert into mm_share_alloc (company_id, date, owner_id, amount, kind, kassa_id, note)
  select k.company_id, k.date, (x ->> 'owner_id')::uuid, (x ->> 'amount')::numeric, 'kassa', k.id, nullif(x ->> 'note', '')
  from jsonb_array_elements(p_parts) x where (x ->> 'amount')::numeric <> 0;
  return (select coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) from mm_share_alloc a where a.kassa_id = k.id);
end $$;

-- Передача между долями (деньги на счёте те же — меняется только «чьи»)
create or replace function mm_share_transfer(p_from uuid, p_to uuid, p_amount numeric, p_date date, p_note text, p_kind text default 'transfer')
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_co uuid := current_profile_company_id();
  v_pair uuid := gen_random_uuid();
begin
  if p_from = p_to then raise exception 'Нельзя передать самому себе'; end if;
  if not (p_amount > 0) then raise exception 'Сумма должна быть больше нуля'; end if;
  if coalesce(btrim(p_note), '') = '' then raise exception 'Укажите, за что передача'; end if;
  if p_kind not in ('transfer', 'correction') then raise exception 'Неверный вид'; end if;
  insert into mm_share_alloc (company_id, date, owner_id, amount, kind, pair_id, note)
  values (v_co, p_date, p_from, -p_amount, p_kind, v_pair, p_note), (v_co, p_date, p_to, p_amount, p_kind, v_pair, p_note);
  return (select jsonb_agg(to_jsonb(a)) from mm_share_alloc a where a.pair_id = v_pair);
end $$;

revoke execute on function mm_share_assign(uuid, jsonb), mm_share_transfer(uuid, uuid, numeric, date, text, text) from public, anon;
grant execute on function mm_share_assign(uuid, jsonb), mm_share_transfer(uuid, uuid, numeric, date, text, text) to authenticated;

-- собственники компании Исмата + черновые настройки (старт 01.01.2027, проценты 40/35/25 —
-- черновик, Исмат уточнит; Р/С = кошелёк 'bank')
insert into mm_owners (company_id, name, kontragent_id, is_main, sort_order)
select c.id, x.name, (select k.id from kontragenty k where k.company_id = c.id and k.name ilike x.pat limit 1), x.main, x.ord
from companies c, (values ('Исмат', 'Турдикулов Исматилла%', true, 1), ('Ишмуратов', 'Ишмуратов Алимджан%', false, 2), ('Ниязов', 'Ниязов Анвар%', false, 3)) as x(name, pat, main, ord)
where c.account_type = 'admin';

update company_settings s set shares = jsonb_build_object(
  'start', '2027-01-01', 'locked', false, 'wallets', jsonb_build_array('bank'),
  'pcts', jsonb_build_array(jsonb_build_object('from', '2026-12-01', 'p',
    (select jsonb_object_agg(o.id, case o.sort_order when 1 then 40 when 2 then 35 else 25 end) from mm_owners o where o.company_id = s.company_id))))
where s.company_id = (select id from companies where account_type = 'admin');
