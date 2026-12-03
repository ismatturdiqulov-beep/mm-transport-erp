-- MM Transport — шаг 5а апгрейда (2026-12-03): валюта у кошелька (наличные доллары Исмата).
-- До сих пор вся касса MM была в сумах. Теперь у кошелька есть валюта (UZS / USD); суммы
-- записей долларового кошелька — в долларах. Остатки кошельков нигде не складываются
-- между собой, поэтому пересчёт валют не нужен.
-- Защита: долларовый кошелёк — только для простых приходов/расходов, переводов между
-- долларовыми кошельками и обмена валют. Всё, что связано с рейсами, контрагентами (акт
-- сверки в сумах), ТО, ТИР/дозволами, авансами, — только сумовые кошельки. Сайт тоже не
-- даёт выбрать долларовый кошелёк в таких местах; здесь — вторая линия защиты.

alter table kassa_wallets add column currency text not null default 'UZS' check (currency in ('UZS', 'USD'));

create or replace function mm_kassa_currency_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if (select currency from kassa_wallets where company_id = new.company_id and id = new.wallet) = 'USD'
     and (new.finance_id is not null or new.trip_id is not null or new.trip_exp_id is not null
          or new.maintenance_id is not null or new.trip_payment_id is not null
          or new.type in ('payout', 'trip_payment')
          or coalesce(new.category, '') in ('dozv_buy', 'tir_buy', 'trip_exp', 'trip_payment', 'payout', 'salary',
                                            'cash_return', 'maintenance', 'fleet_payment')) then
    raise exception 'Долларовый кошелёк — только для простых приходов и расходов и обмена валют. Рейсы, контрагенты, ТО, ТИР/дозволы и авансы — только в сумовых кошельках';
  end if;
  return new;
end $$;

create trigger mm_kassa_currency_guard before insert or update on kassa
  for each row execute function mm_kassa_currency_guard();
