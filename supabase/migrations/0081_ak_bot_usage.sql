-- Блок «Ангрен Каолин» — миграция 31 (2026-12-01): учёт расходов на свободные вопросы боту.
-- Исмат: ограничить свободные вопросы, чтобы не тратить много денег. Лимиты — в ak_settings 'bot'
-- (ask_daily, ask_monthly_usd), расход — здесь, по дню и чату (отдельная таблица, чтобы каждый
-- вопрос не попадал в журнал изменений). Пишет только бот (service_role) через ak_bot_usage_add.

create table ak_bot_usage (
  day        date not null,
  chat_id    bigint not null,
  questions  int not null default 0,
  usd        numeric(12, 4) not null default 0,
  primary key (day, chat_id)
);
alter table ak_bot_usage enable row level security;
create policy ak_read on ak_bot_usage for select to authenticated using (ak_can_read());

create or replace function ak_bot_usage_add(p_day date, p_chat bigint, p_usd numeric)
returns void
language sql
set search_path = public
as $$
  insert into ak_bot_usage (day, chat_id, questions, usd) values (p_day, p_chat, 1, p_usd)
  on conflict (day, chat_id) do update set questions = ak_bot_usage.questions + 1, usd = ak_bot_usage.usd + excluded.usd;
$$;
revoke execute on function ak_bot_usage_add(date, bigint, numeric) from public, anon, authenticated;
grant execute on function ak_bot_usage_add(date, bigint, numeric) to service_role;
