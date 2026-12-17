-- ММ: «Не предусмотрено» для документов (2026-12-17).
-- Ключ = doc_key как на странице «Недостающие документы» (tp, lic, svid, tech, osago, tacho, dopog, contract,
-- pass, dlic, inter, mnp, adr, ptacho). Значение = {note, since}. Выключенный документ не считается недостающим
-- и не запрашивается ботом; включается обратно ползунком в карточке.
-- Отдельная колонка, а не внутри transport.docs: форма редактирования транспорта пересобирает docs целиком.
alter table transport add column docs_na jsonb not null default '{}';
alter table people add column docs_na jsonb not null default '{}';
