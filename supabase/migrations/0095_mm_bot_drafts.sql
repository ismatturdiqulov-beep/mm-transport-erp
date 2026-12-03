-- MM Transport — шаг 7 апгрейда (2026-12-03): быстрая запись расходов через бота.
-- Исмат пишет боту «заправка 500 000» — бот разбирает сумму/категорию/кошелёк (по
-- правилам, без ИИ) и присылает карточку с кнопками. Пока карточка не подтверждена,
-- черновик хранится здесь; после «Записать» — kassa_id созданной записи.
-- Доступ — только у бота (service role): у таблицы включён RLS без политик.

create table mm_bot_drafts (
  id          bigserial primary key,
  company_id  uuid not null references companies(id),
  chat_id     bigint not null,
  text        text not null,
  proposal    jsonb not null,           -- {amount, currency, wallet, cat}
  status      text not null default 'draft' check (status in ('draft', 'saved', 'note', 'cancelled', 'undone')),
  kassa_id    uuid references kassa(id) on delete set null,
  created_at  timestamptz not null default now()
);
alter table mm_bot_drafts enable row level security;
