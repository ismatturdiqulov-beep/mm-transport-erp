-- Блок «Ангрен Каолин» — оплата НДС (2026-12-12).
-- НДС с местных перевозок (12%, внутри цены завода) не входит в прибыль и не делится между партнёрами —
-- до оплаты он лежит в деньгах проекта и является долгом. Новая статья расхода vat_payment «НДС (оплата)»:
-- уменьшает долг по НДС (обзор → «Прочие долги»), но, как и налог на прибыль, НЕ уменьшает прибыль.
-- Функции ak_summary_core и ak_pretax переписываются из их текущих определений заменой одного условия.

alter table ak_expenses drop constraint ak_expenses_category_check;
alter table ak_expenses add constraint ak_expenses_category_check check (category in (
  'loaders', 'broker', 'notary', 'logist_fee', 'accountant_salary', 'profit_tax', 'vat_payment', 'other_fixed', 'other'));

do $$
declare r record; d text; n int;
begin
  for r in select p.oid, p.proname from pg_proc p join pg_namespace s on s.oid = p.pronamespace
           where s.nspname = 'public' and p.proname in ('ak_summary_core', 'ak_pretax') loop
    d := pg_get_functiondef(r.oid);
    n := (length(d) - length(replace(d, 'e.category <> ''profit_tax''', ''))) / length('e.category <> ''profit_tax''');
    if n <> 1 then raise exception 'В % ожидалось одно условие profit_tax, найдено %', r.proname, n; end if;
    execute replace(d, 'e.category <> ''profit_tax''', 'e.category not in (''profit_tax'', ''vat_payment'')');
  end loop;
end $$;
