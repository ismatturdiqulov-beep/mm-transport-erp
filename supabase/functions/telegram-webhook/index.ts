// MM Transport ERP — Telegram bot webhook (Edge Function)
// Один общий бот на всю платформу (не по одному на компанию — изоляция по company_id,
// как и везде в базе).
//
// Доступ к диалогу с ботом — только у контрагента, имеющего отношение хотя бы к одному
// активному подвижному составу: либо как ответственное лицо (fleet.kontragent_id —
// Арендатор/Собственник), либо как назначенный водитель (fleet.driver_id — Наёмный
// водитель, не отвечает за финансы) — решение пользователя 2026-07-20, уточнено 2026-07-21.
//
// Этап 5 (2026-07-20): приём произвольных сообщений (текст/фото/голос) от контрагента —
// сохраняются в driver_messages со статусом 'new', диспетчер обрабатывает их на сайте
// (не в Telegram — решение пользователя: Telegram только для оповещения/подачи, решение
// диспетчер принимает на сайте, где виден весь контекст). Если за контрагентом закреплено
// больше одной машины — сначала спрашиваем, по какой именно, через inline-кнопки
// (callback_query), чтобы не путать сообщения между несколькими ПС одного человека.

import { createClient } from 'npm:@supabase/supabase-js@2';
import Anthropic from 'npm:@anthropic-ai/sdk';
import { parseQuickExpense, aiParseQuickExpense, myWallets } from './quick-expense.ts';
// ключ Claude — тот же аккаунт Исмата, что и у бота «Ангрен Каолин» (секрет проекта)
const anthropic = new Anthropic({ apiKey: Deno.env.get('AK_ANTHROPIC_API_KEY') });

const TELEGRAM_BOT_TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// Разовый секретный код для привязки ЛИЧНОГО Telegram владельца платформы (для
// уведомлений о бэкапах — см. owner_notify, миграция 40) — отдельно от обычной
// привязки контрагентов через telegram_links/link_code. Не хранится в БД, просто
// секрет функции, сравнивается напрямую.
const OWNER_LINK_CODE = Deno.env.get('OWNER_LINK_CODE');

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const BTN_BALANCE = '💰 Мой баланс';
const BTN_DOCS = '📋 Мои документы';
const BTN_OPS = '📊 Последние операции';
// Полный доступ (баланс, документы на машину, последние операции) — у Арендаторов
// (type='tenant') и Собственников (type='mm' в базе — под "driver_mm" исторически
// хранится тип, переименованный из "Водитель ММ" в "Собственник" на уровне
// интерфейса 2026-07-21, сама финансовая роль не менялась). Наёмный водитель
// (type='hired_driver', добавлен 2026-07-21) подключается к тому же боту, но видит
// только свои личные документы (права/медсправка/АДР/тахограф) — он не отвечает
// за финансы и не может быть "ответственным лицом" за ПС (fleet.kontragent_id),
// только фактическим водителем (fleet.driver_id) — решение пользователя 2026-07-21.
const tenantKeyboard = {
  keyboard: [[{ text: BTN_BALANCE }, { text: BTN_DOCS }], [{ text: BTN_OPS }]],
  resize_keyboard: true,
};
const driverKeyboard = {
  keyboard: [[{ text: BTN_DOCS }]],
  resize_keyboard: true,
};
function hasFullAccess(kgType: string | null | undefined) {
  return kgType === 'tenant' || kgType === 'mm';
}
function keyboardFor(kgType: string | null | undefined) {
  return hasFullAccess(kgType) ? tenantKeyboard : driverKeyboard;
}

// Админ-меню владельца платформы — запрос по кнопке, а не автоматическая сводка по
// расписанию (решение пользователя 2026-08-10). Работает только с данными ЕГО
// СОБСТВЕННОЙ компании (companies.account_type='admin'), а не компаний-клиентов —
// подтверждено пользователем отдельно.
const BTN_ADMIN_KASSA = '💰 Касса';
const BTN_ADMIN_KONTRAGENTY = '👥 Контрагенты';
const BTN_ADMIN_TIRDOZV = '📋 ТИР/Дозволы';
const BTN_ADMIN_DEADLINES = '⏰ Сроки';
const BTN_ADMIN_DIALOGS = '💬 Диалоги';
const BTN_ADMIN_FLEET = '🚛 ПС';
const BTN_ADMIN_TASKS = '📝 Задачи и заметки';
const adminKeyboard = {
  keyboard: [
    [{ text: BTN_ADMIN_KASSA }, { text: BTN_ADMIN_KONTRAGENTY }],
    [{ text: BTN_ADMIN_TIRDOZV }, { text: BTN_ADMIN_DEADLINES }],
    [{ text: BTN_ADMIN_DIALOGS }, { text: BTN_ADMIN_FLEET }],
    [{ text: BTN_ADMIN_TASKS }],
  ],
  resize_keyboard: true,
};

async function tg(method: string, payload: any) {
  const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return resp.json();
}

async function sendMessage(chatId: number, text: string, keyboard: any = null) {
  const body: any = { chat_id: chatId, text, parse_mode: 'HTML' };
  if (keyboard) body.reply_markup = keyboard;
  await tg('sendMessage', body);
}

// Служебные вопросы бота владельцу ("Введите тему...", "Что нужно?" и т.п.) не
// должны копиться в чате — решение пользователя 2026-08-11. Бот умеет удалять
// только СВОИ сообщения (не пользовательские — ограничение Telegram), поэтому
// запоминаем id последнего такого сообщения в owner_notify.pending_prompt_msg_id
// и удаляем его перед следующим шагом (см. вызовы ниже). Финальный контент
// (сводки, чек-листы, уведомления о событиях) через эту функцию не отправляем —
// его удалять не нужно, это не мусор, а то, к чему возвращаются.
async function sendTrackedPrompt(ownerRowId: string, chatId: number, text: string, keyboard: any = null) {
  const body: any = { chat_id: chatId, text, parse_mode: 'HTML' };
  if (keyboard) body.reply_markup = keyboard;
  const res: any = await tg('sendMessage', body);
  await supabase.from('owner_notify').update({ pending_prompt_msg_id: res?.result?.message_id || null }).eq('id', ownerRowId);
}

function fmtDate(dateStr: string): string {
  const d = new Date(dateStr);
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
}
function fmtN(n: number): string {
  return Math.round(n).toLocaleString('ru-RU').replace(/,/g, ' ');
}

// ПС, к которым имеет отношение контрагент — либо как финансово ответственный
// (fleet.kontragent_id: Арендатор/Собственник), либо как фактический водитель
// (fleet.driver_id, через его карточку в people) — Наёмный водитель попадает в бот
// именно вторым путём, решение пользователя 2026-07-21.
async function getKgFleets(kontragentId: string): Promise<{ id: string; label: string }[]> {
  const { data: byKg } = await supabase.from('fleet').select('id, label').eq('kontragent_id', kontragentId).neq('active', false);
  const { data: person } = await supabase.from('people').select('id').eq('kontragent_id', kontragentId).maybeSingle();
  let byDriver: any[] = [];
  if (person) {
    const { data } = await supabase.from('fleet').select('id, label').eq('driver_id', person.id).neq('active', false);
    byDriver = data || [];
  }
  const all = [...(byKg || []), ...byDriver];
  const seen = new Set<string>();
  return all.filter((f: any) => (seen.has(f.id) ? false : (seen.add(f.id), true)));
}

// Тот же расчёт, что и getKontragentBalance() в приложении: баланс по ПС + операции
// без привязки к конкретному ПС (кнопка "+Операция").
async function getBalance(kontragentId: string): Promise<number> {
  const { data: fleets } = await supabase.from('fleet').select('balance').eq('kontragent_id', kontragentId);
  const fleetBal = (fleets || []).reduce((s: number, f: any) => s + Number(f.balance || 0), 0);
  const { data: ops } = await supabase.from('finance').select('type, amount, paid').eq('kontragent_id', kontragentId).is('fleet_id', null);
  const genericCharged = (ops || []).filter((o: any) => o.type === 'charge').reduce((s: number, o: any) => s + Number(o.amount || 0), 0);
  const genericPaid = (ops || []).filter((o: any) => o.type === 'payment' || o.type === 'vacation').reduce((s: number, o: any) => s + Number(o.paid || 0), 0);
  return fleetBal - genericCharged + genericPaid;
}

async function getDocumentsText(kontragentId: string): Promise<string> {
  const { data: fleets } = await supabase.from('fleet').select('id, label').eq('kontragent_id', kontragentId);
  const fleetIds = (fleets || []).map((f: any) => f.id);
  if (!fleetIds.length) return 'За вами не закреплён подвижной состав.';

  const { data: tirs } = await supabase
    .from('tirs')
    .select('num, type, expires, fleet_id')
    .in('fleet_id', fleetIds)
    .not('transferred', 'is', null)
    .is('returned_office', null);
  const { data: dozv } = await supabase
    .from('dozv')
    .select('num, country, expires, epermit, closed, returned_office, fleet_id')
    .in('fleet_id', fleetIds)
    .not('issued', 'is', null);
  const heldDozv = (dozv || []).filter((d: any) => (d.epermit ? !d.closed : !d.returned_office));

  const fleetLabel = (id: string) => (fleets || []).find((f: any) => f.id === id)?.label || '';

  const lines: string[] = [];
  (tirs || []).forEach((t: any) => {
    lines.push(`📋 ТИР № ${t.num} (${t.type}) — ${fleetLabel(t.fleet_id)}, до ${fmtDate(t.expires)}`);
  });
  heldDozv.forEach((d: any) => {
    lines.push(`📄 Дозвол № ${d.num} (${d.country}${d.epermit ? ', Е-ПЕРМИТ' : ''}) — ${fleetLabel(d.fleet_id)}${d.expires ? ', до ' + fmtDate(d.expires) : ''}`);
  });

  return lines.length ? lines.join('\n') : 'На руках сейчас нет ни ТИР, ни Дозволов.';
}

const PERSON_DOC_LABELS: Record<string, string> = {
  passport: 'Паспорт', international_passport: 'Загранпаспорт', driver_license: 'Водительское удостоверение',
  mnp: 'Медсправка', tachograph_card: 'Карта тахографа', adr_cert: 'ADR-сертификат',
};
// Личные документы водителя (не машины) — доступны и арендатору, и наёмному водителю,
// если за контрагентом закреплена карточка в разделе "Водители" (people.kontragent_id).
async function getPersonalDocsText(kontragentId: string): Promise<string> {
  const { data: person } = await supabase.from('people').select('id').eq('kontragent_id', kontragentId).maybeSingle();
  if (!person) return 'Личная карточка водителя не найдена.';
  const { data: docs } = await supabase.from('person_docs').select('doc_type, doc_number, expires').eq('person_id', person.id);
  const lines = (docs || [])
    .filter((d: any) => d.doc_number || d.expires)
    .map((d: any) => `🪪 ${PERSON_DOC_LABELS[d.doc_type] || d.doc_type}: № ${d.doc_number || '—'}${d.expires ? ', до ' + fmtDate(d.expires) : ''}`);
  return lines.length ? lines.join('\n') : 'Личные документы пока не заполнены.';
}

// Последние 10 финансовых операций — только для арендаторов (замена полному Акту
// сверки, который по-прежнему нужно запрашивать у диспетчера лично в PDF).
async function getLastOperationsText(kontragentId: string): Promise<string> {
  const { data: rows } = await supabase
    .from('finance')
    .select('date, type, category, description, amount, paid')
    .eq('kontragent_id', kontragentId)
    .order('date', { ascending: false })
    .limit(10);
  if (!rows || !rows.length) return 'Операций пока нет.';
  return rows.map((r: any) => {
    const isCharge = r.type === 'charge';
    const val = isCharge ? r.amount : r.paid;
    return `${isCharge ? '➖' : '➕'} ${fmtDate(r.date)} — ${r.description || r.category || ''}: ${fmtN(Number(val || 0))} сум`;
  }).join('\n');
}

// Скачивает файл у Telegram (нужен токен бота — поэтому только на сервере) и
// перезаливает в приватное хранилище Supabase, чтобы токен бота никогда не попал
// в браузер диспетчера через прямую ссылку на api.telegram.org.
async function relayTelegramFile(fileId: string, companyId: string): Promise<string | null> {
  const info = await tg('getFile', { file_id: fileId });
  if (!info.ok) return null;
  const filePath = info.result.file_path as string;
  const ext = filePath.includes('.') ? filePath.split('.').pop() : 'bin';
  const fileResp = await fetch(`https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`);
  const bytes = new Uint8Array(await fileResp.arrayBuffer());
  const storagePath = `${companyId}/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage.from('driver-messages').upload(storagePath, bytes, {
    contentType: fileResp.headers.get('content-type') || undefined,
  });
  if (error) return null;
  return storagePath;
}

// ============================================================================
// Запросы документов (mm_doc_requests, миграция 0105). Контрагент присылает фото —
// файл уходит в mm-docs (Яндекс «Входящие/Бот» + распознавание), бот сам находит,
// к какому запросу оно относится. В карточку НЕ пишем — Исмат проверяет на сайте.
// ============================================================================
const CRON_SECRET = Deno.env.get('CRON_SECRET');
const DREQ_TYPES: Record<string, string[]> = { tp: ['techpass'], lic: ['license_card'], svid: ['tir_cert'], tech: ['tech_inspection'], osago: ['osago'],
  tacho: ['tachograph_calibration'], dopog: ['dopog_vehicle'], contract: ['lease_contract', 'loan_contract'], pass: ['passport'], dlic: ['driver_license'],
  inter: ['international_passport'], mnp: ['mnp_cert'], adr: ['adr_cert', 'other'], ptacho: ['tachograph_card'] };
const DREQ_LABEL: Record<string, string> = { tp: 'Техпаспорт', lic: 'Лицензионная карточка', svid: 'Свидетельство TIR', tech: 'Техосмотр', osago: 'ОСАГО',
  tacho: 'Калибровка тахографа', dopog: 'ДОПОГ', contract: 'Договор', pass: 'Паспорт', dlic: 'Права', inter: 'Загранпаспорт', mnp: 'Сертификат МНП', adr: 'ДОПОГ', ptacho: 'Карта тахографа' };
const dreqNorm = (x: string) => String(x || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase().replace(/O/g, '0');
const dreqDigits = (x: string) => String(x || '').replace(/\D/g, '');
const dreqPlateMatch = (docPlate: string, cardPlate: string) => dreqNorm(docPlate) === dreqNorm(cardPlate) || (dreqDigits(docPlate).length >= 3 && dreqDigits(docPlate) === dreqDigits(cardPlate));
// обязательный документ? (на прицепах ОСАГО второстепенное — как на сайте)
function dreqRequired(r: any) {
  const t = r.transport?.type || '';
  if (r.person_id) return ['pass', 'dlic', 'inter'].includes(r.doc_key);
  if (/прицеп/i.test(t)) return ['tp', 'svid', 'tech'].includes(r.doc_key);
  if (t === 'Легковой') return ['tp', 'osago', 'tech'].includes(r.doc_key);
  return ['tp', 'lic', 'svid', 'osago', 'tech', 'contract'].includes(r.doc_key);
}
async function notifyOwnerChats(text: string) {
  const { data } = await supabase.from('owner_notify').select('chat_id');
  for (const o of data || []) await sendMessage(Number(o.chat_id), text);
}
// Фото/файл от контрагента → mm-docs (Яндекс «Входящие/Бот» + распознавание). На одном фото может быть
// несколько документов (техпаспорт тягача + прицепа, паспорт + права) — каждый получает свою запись
// mm_doc_requests (общий файл). Чей документ: машина — по госномеру или VIN, человек — по ПИНФЛ или
// номеру документа; оборот без этих данных — к документам того же вида, присланным этим контрагентом
// за последние 30 минут, либо к единственному открытому запросу. Запрошенное дополняет свой запрос,
// остальное — новая запись «без запроса» (found.unrequested). В карточку бот НЕ пишет.
const DREQ_KEY_OF: Record<string, string> = {};
for (const [k, ts] of Object.entries(DREQ_TYPES)) for (const t of ts) if (t !== 'other' && !DREQ_KEY_OF[t]) DREQ_KEY_OF[t] = k;
const DREQ_PERSON_KEYS = ['pass', 'dlic', 'inter', 'mnp', 'adr', 'ptacho'];
const DREQ_SEL = 'id, doc_key, status, files, found, received_at, kontragent_id, transport_id, person_id, transport:transport_id(plate), person:person_id(name)';

async function docRequestIntake(message: any, kgId: string, kgName: string, chatId: number, companyId = ''): Promise<boolean> {
  const photo = Array.isArray(message.photo) && message.photo.length ? message.photo[message.photo.length - 1] : null;
  const doc = message.document && /^(application\/pdf|image\/)/.test(message.document.mime_type || '') ? message.document : null;
  if (!photo && !doc) return false;
  if (!CRON_SECRET || !companyId) return false;
  const info = await tg('getFile', { file_id: (photo || doc).file_id });
  if (!info.ok) return false;
  const fp = info.result.file_path as string;
  const bytes = new Uint8Array(await (await fetch(`https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${fp}`)).arrayBuffer());
  const name = doc?.file_name || (fp.split('/').pop() || 'photo.jpg');
  const ing = await (await fetch(`${SUPABASE_URL}/functions/v1/mm-docs?mode=ingest&name=${encodeURIComponent(name)}`,
    { method: 'POST', headers: { 'x-cron-secret': CRON_SECRET, 'content-type': doc?.mime_type || 'image/jpeg' }, body: bytes })).json().catch(() => null);
  if (!ing?.ok) return false;
  const res = await docIntakeFile(ing.path, ing.documents || [], kgId, companyId);
  if (!res.length) {
    await fetch(`${SUPABASE_URL}/functions/v1/mm-docs?mode=trash-bot&path=${encodeURIComponent(ing.path)}`, { method: 'POST', headers: { 'x-cron-secret': CRON_SECRET } }).catch(() => null);
    return false;
  }
  const today = new Date().toISOString().slice(0, 10);
  const lines = res.map(r => `${DREQ_LABEL[r.key]} — ${r.who}${r.to ? ', до ' + fmtDate(r.to) : ''}${r.to && r.to < today ? ' (⚠️ срок истёк — если есть действующий, пришлите его)' : ''}${r.back ? ' (оборот)' : ''}`);
  await sendMessage(chatId, `✅ Получил:\n${lines.map(l => '• ' + l).join('\n')}\nСпасибо!`);
  const unreq = res.some(r => r.unrequested);
  await notifyOwnerChats(`📥 <b>${kgName}</b> прислал${unreq ? ' (часть — без запроса)' : ''}:\n${lines.map(l => '• ' + l).join('\n')}\nПроверьте на сайте → «Недостающие документы».`);
  return true;
}

// разобрать один распознанный файл; вернуть, к чему он прикреплён
async function docIntakeFile(path: string, docs: any[], kgId: string, companyId: string) {
  const out: { key: string; who: string; to: string; back: boolean; unrequested: boolean }[] = [];
  const done = new Set<string>();
  let transport: any[] | null = null, people: any[] | null = null, pdocs: any[] | null = null;
  const recentIso = new Date(Date.now() - 30 * 60e3).toISOString();
  for (const d of docs) {
    const key = DREQ_KEY_OF[d.doc_type]; if (!key) continue;
    const isPerson = DREQ_PERSON_KEYS.includes(key);
    const plates: string[] = (d.plates || []).filter(Boolean);
    const vin = dreqNorm(d.vin || '');
    let targets: { col: 'transport_id' | 'person_id'; id: string; who: string }[] = [];
    if (!isPerson && (plates.length || vin.length >= 11)) {
      if (!transport) transport = (await supabase.from('transport').select('id, plate, vin, resp_kontragent_id, active').eq('company_id', companyId)).data || [];
      const hits = transport.filter((t: any) => t.active !== false &&
        ((vin.length >= 11 && dreqNorm(t.vin || '') === vin) || plates.some(p => dreqPlateMatch(p, t.plate))));
      const mine = hits.filter((t: any) => t.resp_kontragent_id === kgId);
      const one = mine.length === 1 ? mine[0] : hits.length === 1 ? hits[0] : null;
      if (one) targets = [{ col: 'transport_id', id: one.id, who: one.plate }];
    } else if (isPerson && (d.pinfl || d.number)) {
      if (!people) people = (await supabase.from('people').select('id, name, pinfl').eq('company_id', companyId)).data || [];
      let hit = d.pinfl ? people.filter((p: any) => p.pinfl && dreqDigits(p.pinfl) === dreqDigits(d.pinfl)) : [];
      if (!hit.length && d.number) {
        if (!pdocs) pdocs = (await supabase.from('person_docs').select('person_id, doc_number').in('person_id', people.map((p: any) => p.id))).data || [];
        const ids = new Set(pdocs.filter((x: any) => x.doc_number && dreqNorm(x.doc_number) === dreqNorm(d.number)).map((x: any) => x.person_id));
        hit = people.filter((p: any) => ids.has(p.id));
      }
      if (hit.length === 1) targets = [{ col: 'person_id', id: hit[0].id, who: hit[0].name }];
    }
    let back = false;
    if (!targets.length) {
      // нет госномера/VIN/ПИНФЛ (обычно оборот) — к недавно присланным документам этого вида от этого контрагента
      const { data: rec } = await supabase.from('mm_doc_requests').select(DREQ_SEL).eq('kontragent_id', kgId).eq('doc_key', key).eq('status', 'received').gt('received_at', recentIso);
      let cand: any[] = rec || [];
      if (!cand.length) {
        const { data: req } = await supabase.from('mm_doc_requests').select(DREQ_SEL).eq('kontragent_id', kgId).eq('doc_key', key).eq('status', 'requested');
        cand = (req || []).length === 1 ? req! : [];
      } else back = true;
      targets = cand.map((r: any) => ({ col: r.transport_id ? 'transport_id' : 'person_id', id: r.transport_id || r.person_id, who: r.transport?.plate || r.person?.name || '' }));
    }
    for (const t of targets) {
      const tag = t.id + ':' + key;
      if (done.has(tag)) continue;
      done.add(tag);
      const fresh = { doc_type: d.doc_type, num: d.number || '', from: d.issued || '', to: d.expires || '', plates, vin: d.vin || '', person: d.person || '', confidence: d.confidence || '' };
      const { data: ex } = await supabase.from('mm_doc_requests').select(DREQ_SEL).eq(t.col, t.id).eq('doc_key', key).in('status', ['requested', 'received']).maybeSingle();
      // когда документ опознан по VIN/госномеру/ПИНФЛ — его номер и даты точно этого документа; иначе только дополняем пустое
      const sure = !back && (plates.length || vin.length >= 11 || d.pinfl);
      if (ex) {
        const old = (ex as any).found || {};
        const merged: any = { ...old };
        for (const k of ['doc_type', 'num', 'from', 'to', 'person', 'vin'] as const) if ((fresh as any)[k] && (sure || !old[k])) merged[k] = (fresh as any)[k];
        merged.plates = [...new Set([...(old.plates || []), ...plates])];
        if (fresh.confidence === 'low' || old.confidence === 'low') merged.confidence = 'low'; else merged.confidence = old.confidence || fresh.confidence;
        const files = (ex as any).files || [];
        if (!files.some((f: any) => f.path === path)) files.push({ path, side: d.side || '' });
        await supabase.from('mm_doc_requests').update({ status: 'received', received_at: new Date().toISOString(), files, found: merged }).eq('id', (ex as any).id);
        out.push({ key, who: t.who, to: merged.to || '', back, unrequested: !!old.unrequested });
      } else {
        const { error } = await supabase.from('mm_doc_requests').insert({ company_id: companyId, kontragent_id: kgId, [t.col]: t.id, doc_key: key, status: 'received',
          files: [{ path, side: d.side || '' }], found: { ...fresh, unrequested: true }, received_at: new Date().toISOString() });
        if (error) { console.error('doc intake insert', error); continue; }
        out.push({ key, who: t.who, to: fresh.to, back, unrequested: true });
      }
    }
  }
  return out;
}

async function docRequestDecline(cq: any, reqId: string) {
  const chatId: number = cq.message.chat.id;
  const { data: r } = await supabase.from('mm_doc_requests')
    .select('id, kontragent_id, doc_key, status, person_id, transport:transport_id(plate, type), person:person_id(name), kontragent:kontragent_id(name)').eq('id', reqId).maybeSingle();
  const { data: link } = await supabase.from('telegram_links').select('kontragent_id').eq('telegram_user_id', chatId).eq('active', true).maybeSingle();
  if (!r || !link || link.kontragent_id !== (r as any).kontragent_id) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Запрос не найден' }); return; }
  // убрать нажатую кнопку из сообщения
  const kb = (cq.message.reply_markup?.inline_keyboard || []).filter((row: any[]) => !row.some(b => b.callback_data === cq.data));
  await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: kb } });
  const who = (r as any).transport?.plate || (r as any).person?.name || '';
  if ((r as any).status !== 'requested') { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Уже учтено' }); return; }
  await supabase.from('mm_doc_requests').update({ status: 'declined', declined_at: new Date().toISOString() }).eq('id', reqId);
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Принято' });
  const req = dreqRequired(r);
  await sendMessage(chatId, req
    ? `Понял: ${DREQ_LABEL[(r as any).doc_key]} на ${who} нет. Это обязательный документ — сообщу диспетчеру.`
    : `Понял: ${DREQ_LABEL[(r as any).doc_key]} на ${who} нет. Больше не спрашиваю.`);
  if (req) await notifyOwnerChats(`❌ <b>${(r as any).kontragent?.name || ''}</b>: ${DREQ_LABEL[(r as any).doc_key]} на ${who} — нет (обязательный документ).`);
}

async function createDriverMessage(opts: {
  companyId: string; telegramLinkId: string | null; fleetId: string | null;
  messageText: string | null; photoPath: string | null; voicePath: string | null;
}) {
  const { data, error } = await supabase.from('driver_messages').insert({
    company_id: opts.companyId, telegram_link_id: opts.telegramLinkId, fleet_id: opts.fleetId,
    message_text: opts.messageText, photo_url: opts.photoPath, voice_url: opts.voicePath, status: 'new',
  }).select().single();
  return { data, error };
}

// ============================================================================
// Админ-меню владельца платформы (по запросу, не сводкой) — работает только с
// данными компании самого владельца, companies.account_type='admin'.
// ============================================================================

let _adminCompanyIdCache: string | null = null;
async function getAdminCompanyId(): Promise<string | null> {
  if (_adminCompanyIdCache) return _adminCompanyIdCache;
  const { data } = await supabase.from('companies').select('id').eq('account_type', 'admin').maybeSingle();
  _adminCompanyIdCache = data?.id || null;
  return _adminCompanyIdCache;
}

// Касса: остаток по каждому кошельку = initial_balance + приход − расход, как на
// странице "Касса" в приложении. Переводы между кошельками в базе не хранятся типом
// 'transfer' — приложение пишет их парой строк (expense в источник + income в
// назначение, см. transferBetweenWallets в index.html), поэтому отдельная обработка
// 'transfer' не нужна.
async function getKassaSummaryText(companyId: string): Promise<string> {
  const { data: wallets } = await supabase.from('kassa_wallets').select('id, name, icon, initial_balance')
    .eq('company_id', companyId).neq('active', false);
  if (!wallets || !wallets.length) return 'Кошельки не настроены.';
  const { data: ops } = await supabase.from('kassa').select('wallet, type, amount').eq('company_id', companyId);
  const lines = wallets.map((w: any) => {
    const walletOps = (ops || []).filter((o: any) => o.wallet === w.id);
    const inc = walletOps.filter((o: any) => o.type === 'income' || o.type === 'trip_payment')
      .reduce((s: number, o: any) => s + Number(o.amount || 0), 0);
    const exp = walletOps.filter((o: any) => o.type === 'expense' || o.type === 'payout')
      .reduce((s: number, o: any) => s + Number(o.amount || 0), 0);
    const bal = Number(w.initial_balance || 0) + inc - exp;
    return `${w.icon || '💰'} ${w.name}: <b>${fmtN(bal)} сум</b>`;
  });
  return lines.join('\n');
}

async function findKontragenty(companyId: string, query: string): Promise<{ id: string; name: string }[]> {
  const { data } = await supabase.from('kontragenty').select('id, name').eq('company_id', companyId)
    .ilike('name', `%${query}%`).limit(5);
  return data || [];
}
async function getKontragentSummaryText(kontragentId: string, name: string): Promise<string> {
  const bal = await getBalance(kontragentId);
  const balLabel = bal < 0 ? `Долг: ${fmtN(-bal)} сум` : bal > 0 ? `Переплата: ${fmtN(bal)} сум` : 'Баланс: 0';
  const opsText = await getLastOperationsText(kontragentId);
  return `👤 <b>${name}</b>\n💰 ${balLabel}\n\n📊 Последние операции:\n${opsText}`;
}

// Те же состояния, что tirGetState()/dozGetState() в index.html — здесь мирим
// напрямую с сырыми колонками БД (snake_case), так как у Edge Function нет
// camelCase-слоя маппинга, которым пользуется браузерный код.
function tirState(t: any): string {
  if (t.returned_asmap) return 'asmaf';
  if (t.transferred && t.returned_office) return 'office';
  if (t.transferred && !t.returned_office) return 'issued';
  return 'free';
}
function dozState(d: any): string {
  if (d.epermit && d.used === true) return 'closed';
  if (d.returned_mt) return 'mintrans';
  if (d.issued && d.returned_office) return 'office';
  if (d.issued && !d.returned_office) return 'issued';
  return 'free';
}
function daysDiff(d1: string, d2: string): number {
  return Math.floor((new Date(d1).getTime() - new Date(d2).getTime()) / 86400000);
}

async function getTirDozvSummaryText(companyId: string): Promise<string> {
  const todayStr = new Date().toISOString().slice(0, 10);
  const { data: tirs } = await supabase.from('tirs')
    .select('expires, transferred, returned_office, returned_asmap').eq('company_id', companyId);
  const { data: dozv } = await supabase.from('dozv')
    .select('expires, epermit, used, issued, returned_office, returned_mt').eq('company_id', companyId);

  const tirFree = (tirs || []).filter((t: any) => tirState(t) === 'free').length;
  const tirIssued = (tirs || []).filter((t: any) => tirState(t) === 'issued').length;
  const tirSoon = (tirs || []).filter((t: any) =>
    tirState(t) !== 'asmaf' && t.expires && daysDiff(t.expires, todayStr) <= 10).length;

  const dozFree = (dozv || []).filter((d: any) => dozState(d) === 'free').length;
  const dozIssued = (dozv || []).filter((d: any) => dozState(d) === 'issued').length;
  const dozSoon = (dozv || []).filter((d: any) => {
    const st = dozState(d);
    return st !== 'closed' && st !== 'mintrans' && d.expires && daysDiff(d.expires, todayStr) <= 10;
  }).length;

  return `📋 <b>ТИР:</b>\nСвободно в офисе: ${tirFree}\nНа руках: ${tirIssued}\nСрок истекает ≤10 дн.: ${tirSoon}\n\n`
    + `📄 <b>Дозволы:</b>\nСвободно в офисе: ${dozFree}\nНа руках: ${dozIssued}\nСрок истекает ≤10 дн.: ${dozSoon}`;
}

// "Сроки" в боте — упрощённая версия страницы "Сроки" (топ-10 ближайших/просроченных
// суммарно, а не полный список по каждому из 14 типов документов) — решение
// пользователя 2026-08-10. Источники данных те же, что у getDeadlinesByType() в
// index.html: transport.docs (jsonb) + transport.techpass/contract_end, и
// person_docs (реляционная таблица, а не people.docs — people.docs собирается в
// браузере ИЗ person_docs через DOC_TYPE_REVERSE, см. mapPersonFromDb).
const DEADLINE_LABELS: Record<string, string> = {
  t_lic: 'Лицензия транспорта', t_svid: 'Свидетельство о допущении', t_tech: 'Техосмотр',
  t_dopog: 'ДОПОГ транспорта', t_tacho: 'Сертификат тахографа (машина)', t_osago: 'ОСАГО',
  t_techpass: 'Техпаспорт', t_rent: 'Договор аренды',
};
async function getDeadlinesSummaryText(companyId: string): Promise<string> {
  const todayStr = new Date().toISOString().slice(0, 10);
  type Item = { label: string; name: string; date: string; daysLeft: number };
  const items: Item[] = [];
  const push = (label: string, name: string, date: string | null | undefined) => {
    if (!date) return;
    const daysLeft = daysDiff(date, todayStr);
    // techpass в базе иногда хранит номер документа, а не дату (реальные данные,
    // проверено 2026-08-10) — new Date('AAF 2993271') даёт Invalid Date → NaN,
    // такую запись просто пропускаем, а не шлём "просрочено на NaN дн.".
    if (!Number.isFinite(daysLeft)) return;
    items.push({ label, name, date, daysLeft });
  };

  const { data: transport } = await supabase.from('transport')
    .select('callsign, plate, docs, techpass, owner, contract_end').eq('company_id', companyId).neq('active', false);
  (transport || []).forEach((t: any) => {
    const d = t.docs || {};
    const n = (t.callsign || '') + (t.plate ? ` (${t.plate})` : '');
    push(DEADLINE_LABELS.t_lic, n, d.lic?.to);
    push(DEADLINE_LABELS.t_svid, n, d.svid?.to);
    push(DEADLINE_LABELS.t_tech, n, d.tech?.to);
    push(DEADLINE_LABELS.t_dopog, n, d.dopog?.to);
    push(DEADLINE_LABELS.t_tacho, n, d.tacho?.to);
    (d.osago || []).forEach((o: any) => { if (o.to) push(DEADLINE_LABELS.t_osago, n + (o.country ? ` (${o.country})` : ''), o.to); });
    push(DEADLINE_LABELS.t_techpass, n, t.techpass);
    if (t.owner === 'Аренда') push(DEADLINE_LABELS.t_rent, n, t.contract_end);
  });

  const { data: people } = await supabase.from('people').select('id, name').eq('company_id', companyId).neq('active', false);
  const peopleIds = (people || []).map((p: any) => p.id);
  if (peopleIds.length) {
    const { data: docs } = await supabase.from('person_docs').select('person_id, doc_type, expires').in('person_id', peopleIds);
    (docs || []).forEach((doc: any) => {
      if (!doc.expires) return;
      const personName = (people || []).find((p: any) => p.id === doc.person_id)?.name || '';
      push(PERSON_DOC_LABELS[doc.doc_type] || doc.doc_type, personName, doc.expires);
    });
  }

  items.sort((a, b) => a.daysLeft - b.daysLeft);
  const top = items.slice(0, 10);
  if (!top.length) return 'Ближайших сроков не найдено.';
  return top.map((i) => {
    const mark = i.daysLeft <= 7 ? '🔴' : i.daysLeft <= 30 ? '🟡' : '⚪';
    const daysLabel = i.daysLeft < 0 ? `просрочено на ${-i.daysLeft} дн.` : `через ${i.daysLeft} дн.`;
    return `${mark} ${i.label} — ${i.name}: ${fmtDate(i.date)} (${daysLabel})`;
  }).join('\n');
}

// Диалоги: последние сообщения от контрагентов (не только необработанные — владелец
// просил "какие сообщения приходили", то есть недавнюю активность в целом).
async function getRecentDialogsText(companyId: string): Promise<string> {
  const { data: msgs } = await supabase.from('driver_messages')
    .select('message_text, photo_url, voice_url, status, created_at, telegram_link_id')
    .eq('company_id', companyId).order('created_at', { ascending: false }).limit(5);
  if (!msgs || !msgs.length) return 'Сообщений пока не было.';

  const linkIds = [...new Set(msgs.map((m: any) => m.telegram_link_id).filter(Boolean))];
  const { data: links } = linkIds.length
    ? await supabase.from('telegram_links').select('id, kontragent_id').in('id', linkIds)
    : { data: [] as any[] };
  const kgIds = [...new Set((links || []).map((l: any) => l.kontragent_id))];
  const { data: kgs } = kgIds.length
    ? await supabase.from('kontragenty').select('id, name').in('id', kgIds)
    : { data: [] as any[] };
  const nameFor = (linkId: string) => {
    const link = (links || []).find((l: any) => l.id === linkId);
    return (kgs || []).find((k: any) => k.id === link?.kontragent_id)?.name || 'Неизвестный';
  };

  return msgs.map((m: any) => {
    const who = nameFor(m.telegram_link_id);
    const content = m.message_text || (m.photo_url ? '📷 Фото' : m.voice_url ? '🎤 Голосовое' : '(пусто)');
    const mark = m.status === 'new' ? '🆕 ' : '';
    return `${mark}<b>${who}</b>: ${content}`;
  }).join('\n');
}

async function findFleet(companyId: string, query: string): Promise<{ id: string; label: string }[]> {
  const { data } = await supabase.from('fleet').select('id, label').eq('company_id', companyId)
    .ilike('label', `%${query}%`).limit(5);
  return data || [];
}
// Карточка ПС (2026-08-28) — две отправляемые в бот версии, зеркалящие печатные
// карточки на сайте (printFleetCardBrief/Full): краткая безопасна для пересылки
// заказчику (только данные ТС + водителя), подробная — служебная, с балансом и
// сроками всех документов, без кнопки "переслать" в интерфейсе — решение
// пользователя ("Подробная — только для своих").
function isExpDate(dateStr?: string | null): boolean {
  if (!dateStr) return false;
  return new Date(dateStr) < new Date();
}
// people не хранит docs как jsonb (в отличие от transport) — документы водителя
// лежат в отдельной таблице person_docs (person_id, doc_type, doc_number, issued,
// expires, note), тот же формат что на сайте строит mapPersonFromDb() из doc-строк.
const PERSON_DOC_TYPE_REVERSE: Record<string, string> = {
  passport: 'pass', international_passport: 'inter', driver_license: 'lic',
  mnp: 'mnp', tachograph_card: 'tacho', adr_cert: 'adr',
};
async function getFleetCardData(fleetId: string) {
  const { data: f } = await supabase.from('fleet').select('*').eq('id', fleetId).single();
  if (!f) return null;
  const [{ data: kg }, { data: truck }, { data: trailer }, { data: driver }, { data: driverDocRows }] = await Promise.all([
    f.kontragent_id ? supabase.from('kontragenty').select('name').eq('id', f.kontragent_id).single() : Promise.resolve({ data: null }),
    f.truck_id ? supabase.from('transport').select('callsign, plate, brand, model, year, type, docs').eq('id', f.truck_id).single() : Promise.resolve({ data: null }),
    f.trailer_id ? supabase.from('transport').select('callsign, plate, brand, model, year, type, docs').eq('id', f.trailer_id).single() : Promise.resolve({ data: null }),
    f.driver_id ? supabase.from('people').select('name, phone, address').eq('id', f.driver_id).single() : Promise.resolve({ data: null }),
    f.driver_id ? supabase.from('person_docs').select('doc_type, doc_number, issued, expires, note').eq('person_id', f.driver_id) : Promise.resolve({ data: [] }),
  ]);
  const dp: Record<string, any> = {};
  (driverDocRows || []).forEach((d: any) => {
    const key = PERSON_DOC_TYPE_REVERSE[d.doc_type];
    if (key) dp[key] = { num: d.doc_number || '', from: d.issued || '', to: d.expires || '', org: d.note || '' };
  });
  return { f, kg, truck, trailer, driver, dp };
}
function vehLineBrief(t: any): string | null {
  if (!t) return null;
  const d = t.docs || {};
  const dopogOk = d.dopog?.to && !isExpDate(d.dopog.to);
  const weight = d.weight && (d.weight.net || d.weight.gross) ? `${d.weight.net || '—'}/${d.weight.gross || '—'} кг` : null;
  return `${t.type || 'ТС'}: ${t.callsign} (${t.plate || '—'}), ${[t.brand, t.model].filter(Boolean).join(' ') || '—'}${t.year ? ', ' + t.year : ''}${weight ? ', масса ' + weight : ''}, ДОПОГ: ${dopogOk ? 'да' : 'нет'}`;
}
async function getFleetCardTextBrief(fleetId: string): Promise<string> {
  const card = await getFleetCardData(fleetId);
  if (!card) return 'ПС не найдено.';
  const { f, truck, trailer, driver, dp } = card;
  const lines = [
    `🚛 <b>${f.label}</b> — краткая карточка`,
    vehLineBrief(truck), vehLineBrief(trailer),
    driver ? `Водитель: ${(driver as any).name}, тел. ${(driver as any).phone || '—'}` : 'Водитель: —',
    dp.inter?.num ? `Загранпаспорт: ${dp.inter.num}${dp.inter.to ? ' до ' + fmtDate(dp.inter.to) : ''}` : null,
    dp.lic?.num ? `Вод. права: ${dp.lic.num}${dp.lic.to ? ' до ' + fmtDate(dp.lic.to) : ''}` : null,
  ].filter(Boolean);
  return lines.join('\n');
}
function docLineFull(label: string, d: any): string | null {
  if (!d || (!d.num && !d.to)) return null;
  return `  ${label}: ${d.num || '—'}${d.to ? ', до ' + fmtDate(d.to) : ''}`;
}
function vehBlockFull(t: any): string {
  if (!t) return '  не назначено';
  const d = t.docs || {};
  const lines = [
    `  ${t.callsign} · ${t.plate || '—'} · ${[t.brand, t.model].filter(Boolean).join(' ')}${t.year ? ' (' + t.year + ')' : ''}`,
    docLineFull('Лицензия', d.lic), docLineFull('Свидетельство', d.svid),
    d.tech?.to ? `  Техосмотр: до ${fmtDate(d.tech.to)}` : null,
    docLineFull('ДОПОГ', d.dopog), docLineFull('Тахограф', d.tacho),
    ...(d.osago || []).map((o: any) => docLineFull('ОСАГО' + (o.country ? ' (' + o.country + ')' : ''), o)),
  ].filter(Boolean);
  return lines.join('\n');
}
async function getFleetCardTextFull(fleetId: string): Promise<string> {
  const card = await getFleetCardData(fleetId);
  if (!card) return 'ПС не найдено.';
  const { f, kg, truck, trailer, driver, dp } = card;
  const lines = [
    `🚛 <b>${f.label}</b> — подробная карточка (служебное)`,
    `Контрагент: ${(kg as any)?.name || '—'}`,
    `Баланс: ${fmtN(f.balance || 0)} сум`,
    `План: ${f.plan > 0 ? fmtN(f.plan) + ' сум' : '—'}`,
    f.contract_end ? `Договор до: ${fmtDate(f.contract_end)}` : null,
    '',
    '<b>Тягач:</b>', vehBlockFull(truck),
    '',
    '<b>Прицеп:</b>', vehBlockFull(trailer),
    '',
    '<b>Водитель:</b>',
    driver ? `  ${(driver as any).name} · ${(driver as any).phone || '—'}` : '  не назначен',
    docLineFull('Паспорт', dp.pass), docLineFull('Загранпаспорт', dp.inter), docLineFull('Вод. права', dp.lic),
    docLineFull('Мед.справка', dp.mnp), docLineFull('Тахокарта', dp.tacho), docLineFull('АДР', dp.adr),
  ].filter((l) => l !== null);
  return lines.join('\n');
}

// ============================================================================
// Задачи и заметки владельца — чек-лист через Telegram (2026-08-11). Настоящий
// Telegram-чек-лист (sendChecklist) доступен только через Telegram Business API,
// не обычным ботам — обсуждено и отклонено пользователем. Имитируем тем же
// эффектом через inline-клавиатуру: каждая задача — своя кнопка-строка с
// чекбоксом в тексте (⬜/☑️), тап переключает статус и перерисовывает то же
// сообщение (editMessageText), без спама новых сообщений — максимально похоже
// на нативный чек-лист.
function truncateForButton(text: string): string {
  // callback_data и текст кнопки Telegram ограничены — с запасом урезаем длинные
  // задачи в отображении (полный текст всё равно хранится в базе целиком).
  return text.length > 60 ? text.slice(0, 57) + '…' : text;
}
// Дата теперь у ПАЧКИ (темы), не у каждой задачи по отдельности — решение
// пользователя 2026-08-11 после первого живого теста ("мы же пишем тему на пачку
// задачи, там и должно стоять дата"). Если тема не написана (кнопка "Без темы"),
// сама дата и подставляется вместо темы — тогда вторая строка с датой была бы
// просто повтором, поэтому её не дублируем.
function taskListText(theme: string, date: string, tasks: any[]): string {
  const done = tasks.filter((t) => t.status === 'done').length;
  const dateLabel = fmtDate(date);
  const dateLine = theme !== dateLabel ? `\n${dateLabel}` : '';
  return `📝 <b>${theme}</b>${dateLine}\n${done}/${tasks.length} выполнено`;
}
function taskListKeyboard(tasks: any[]) {
  return {
    inline_keyboard: tasks.map((t) => [{
      text: `${t.status === 'done' ? '☑️' : '⬜'} ${truncateForButton(t.text)}`,
      callback_data: `task_toggle:${t.id}`,
    }]),
  };
}
// Списки с хотя бы одной открытой задачей — полностью закрытые списки не лезут
// в актив каждый раз (доступны на сайте), только то, что реально ещё не сделано.
// Старые сверху (ascending) — то, что дольше всего висит нерешённым, должно
// решаться в первую очередь, решение пользователя 2026-08-11.
async function getOpenTaskLists(companyId: string): Promise<{ list: any; tasks: any[] }[]> {
  const { data: lists } = await supabase.from('owner_task_lists').select('id, theme, date')
    .eq('company_id', companyId).order('date', { ascending: true });
  if (!lists || !lists.length) return [];
  const { data: allTasks } = await supabase.from('owner_tasks').select('id, list_id, text, status')
    .in('list_id', lists.map((l: any) => l.id)).order('created_at', { ascending: true });
  const out: { list: any; tasks: any[] }[] = [];
  for (const list of lists) {
    const tasks = (allTasks || []).filter((t: any) => t.list_id === list.id);
    if (tasks.some((t: any) => t.status === 'open')) out.push({ list, tasks });
  }
  return out;
}
async function sendTaskLists(chatId: number, companyId: string) {
  const openLists = await getOpenTaskLists(companyId);
  if (!openLists.length) {
    await sendMessage(chatId, 'Открытых задач нет.', adminKeyboard);
  } else {
    for (const { list, tasks } of openLists) {
      await tg('sendMessage', {
        chat_id: chatId, text: taskListText(list.theme, list.date, tasks), parse_mode: 'HTML',
        reply_markup: taskListKeyboard(tasks),
      });
    }
  }
}
// Тап по задаче в уже отправленном чек-листе — переключает туда-обратно (как
// в настоящем чек-листе можно и снять галочку), перерисовывает то же сообщение.
async function toggleTaskAndRerender(chatId: number, messageId: number, taskId: string) {
  const { data: task } = await supabase.from('owner_tasks').select('id, list_id, status').eq('id', taskId).maybeSingle();
  if (!task) return;
  const newStatus = task.status === 'done' ? 'open' : 'done';
  await supabase.from('owner_tasks').update({
    status: newStatus, completed_at: newStatus === 'done' ? new Date().toISOString() : null,
  }).eq('id', taskId);
  const { data: list } = await supabase.from('owner_task_lists').select('id, theme, date').eq('id', task.list_id).maybeSingle();
  if (!list) return;
  const { data: tasks } = await supabase.from('owner_tasks').select('id, text, status')
    .eq('list_id', task.list_id).order('created_at', { ascending: true });
  await tg('editMessageText', {
    chat_id: chatId, message_id: messageId, text: taskListText(list.theme, list.date, tasks || []), parse_mode: 'HTML',
    reply_markup: taskListKeyboard(tasks || []),
  });
  // editMessageText умеет нести только инлайн-кнопки самого чек-листа, а
  // обычную (нижнюю) клавиатуру — нет. После серии отметок клиент Telegram
  // сворачивает её, раз её давно не переотправляли (баг найден пользователем
  // 2026-08-11: кнопки пропадали после отметки задач, возвращались только
  // после следующего обычного сообщения). Переотправляем коротким служебным
  // сообщением — самоудалится при следующем действии, тот же механизм, что и
  // у остальных служебных подсказок.
  const { data: ownerRow } = await supabase.from('owner_notify').select('id, pending_prompt_msg_id').eq('chat_id', chatId).maybeSingle();
  if (ownerRow) {
    if (ownerRow.pending_prompt_msg_id) {
      await tg('deleteMessage', { chat_id: chatId, message_id: ownerRow.pending_prompt_msg_id });
    }
    await sendTrackedPrompt(ownerRow.id, chatId, '✓', adminKeyboard);
  }
}

// ================= Быстрая запись расхода (шаг 7, 2026-12-03) =================
// Исмат пишет «заправка 500 000» — бот предлагает запись с кнопками. Без суммы —
// заметка, как раньше. Запись — только после «✅ Записать».
const QE_BUILTIN: Record<string, string> = {
  fuel: '⛽ Топливо', repair: '🔧 Ремонт / запчасти', salary: '👤 Зарплата', tax: '🏛 Налоги',
  office: '🏢 Офис', comm: '📱 Связь', other: '📦 Прочее',
};
async function qeContext(companyId: string) {
  const [{ data: cs }, { data: ws }] = await Promise.all([
    supabase.from('company_settings').select('expense_cats, fx_rates').eq('company_id', companyId).maybeSingle(),
    supabase.from('kassa_wallets').select('id, name, icon, currency, active, sort_order').eq('company_id', companyId).order('sort_order'),
  ]);
  const cats = ((cs?.expense_cats || []) as any[]).filter((c) => !c.hidden);
  return { cats, wallets: (ws || []) as any[], usdRate: Number(cs?.fx_rates?.USD || 0) };
}
function qeCatLabel(ctx: any, id: string) {
  const c = ctx.cats.find((x: any) => x.id === id);
  return c ? `${c.icon ? c.icon + ' ' : ''}${c.name}` : (QE_BUILTIN[id] || id);
}
function qeWallet(ctx: any, id: string) { return ctx.wallets.find((w: any) => w.id === id) || { id, name: id }; }
function qeCur(ctx: any, wid: string) { return (qeWallet(ctx, wid).currency || 'UZS') === 'USD' ? '$' : 'сум'; }
function qeCardText(d: any, ctx: any, head = '💸 <b>Записать расход?</b>') {
  const p = d.proposal, w = qeWallet(ctx, p.wallet);
  return `${head}\n<b>${fmtN(p.amount)} ${qeCur(ctx, p.wallet)}</b> · ${w.icon || '💰'} ${w.name}\nКатегория: ${qeCatLabel(ctx, p.cat)}\n<i>«${String(d.text).replace(/</g, '&lt;').slice(0, 200)}»</i>`;
}
function qeKeyboard(id: number) {
  return { inline_keyboard: [
    [{ text: '✅ Записать', callback_data: `qe_ok:${id}` }],
    [{ text: '🏷 Категория', callback_data: `qe_cm:${id}` }, { text: '👛 Кошелёк', callback_data: `qe_wm:${id}` }],
    [{ text: '📝 Это заметка', callback_data: `qe_note:${id}` }, { text: '❌ Отмена', callback_data: `qe_no:${id}` }],
  ] };
}
// ВЫКЛЮЧЕНО (Исмат 2026-12-03: «запись расходов через бота оставим на потом»). Код готов,
// включить — QE_ENABLED = true (и нужен рабочий ключ Claude: AK_ANTHROPIC_API_KEY).
const QE_ENABLED = false;
async function qeTryPropose(chatId: number, companyId: string, text: string): Promise<boolean> {
  if (!QE_ENABLED) return false;
  if (!/d/.test(text)) return false;                       // без цифр — сразу заметка, ИИ не тратим
  const ctx = await qeContext(companyId);
  let p: any = null;
  try {
    const ai = await aiParseQuickExpense(text, ctx.cats, ctx.wallets, anthropic);
    if (ai === 'note') return false;                          // ИИ решил: это заметка
    p = ai;
  } catch (e) { console.error('ai parse', e); }
  if (!p) p = parseQuickExpense(text, ctx.cats, ctx.wallets); // запасной вариант — правила
  if (!p) return false;
  const { data: d, error } = await supabase.from('mm_bot_drafts').insert({ company_id: companyId, chat_id: chatId, text, proposal: p }).select().single();
  if (error || !d) return false;
  await tg('sendMessage', { chat_id: chatId, text: qeCardText(d, ctx), parse_mode: 'HTML', reply_markup: qeKeyboard(d.id) });
  return true;
}
async function qeEdit(cq: any, text: string, keyboard: any = { inline_keyboard: [] }) {
  await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text, parse_mode: 'HTML', reply_markup: keyboard });
}
// Возвращает true, если нажатие было по карточке быстрой записи.
async function qeCallback(cq: any): Promise<boolean> {
  const m = /^qe_(ok|cm|wm|note|no|undo|c|w):(\d+)(?::(.+))?$/.exec(cq.data || '');
  if (!m) return false;
  const [, op, idStr, arg] = m;
  const chatId = cq.message.chat.id;
  const answer = (text = '', alert = false) => tg('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert });
  const { data: owner } = await supabase.from('owner_notify').select('id').eq('chat_id', chatId).maybeSingle();
  const { data: d } = await supabase.from('mm_bot_drafts').select('*').eq('id', Number(idStr)).maybeSingle();
  if (!owner || !d || Number(d.chat_id) !== Number(chatId)) { await answer('Недоступно', true); return true; }
  const ctx = await qeContext(d.company_id);
  if (op === 'undo') {
    if (d.status !== 'saved' || !d.kassa_id) { await answer('Нечего отменять'); return true; }
    const { error } = await supabase.rpc('mm_cancel_kassa', { p_id: d.kassa_id, p_reason: 'отменено в боте' });
    if (error) { await answer('Не удалось: ' + error.message, true); return true; }
    await supabase.from('mm_bot_drafts').update({ status: 'undone' }).eq('id', d.id);
    await qeEdit(cq, qeCardText(d, ctx, '↩ <b>Запись отменена</b> (в кассе осталась с пометкой «отменена»)'));
    await answer('Отменено'); return true;
  }
  if (d.status !== 'draft') { await answer('Уже решено'); return true; }
  if (op === 'no') {
    await supabase.from('mm_bot_drafts').update({ status: 'cancelled' }).eq('id', d.id);
    await qeEdit(cq, qeCardText(d, ctx, '❌ <b>Не записано</b>')); await answer(); return true;
  }
  if (op === 'note') {
    await createDriverMessage({ companyId: d.company_id, telegramLinkId: null, fleetId: null, messageText: `📝 Заметка (директор): ${d.text}`, photoPath: null, voicePath: null });
    await supabase.from('mm_bot_drafts').update({ status: 'note' }).eq('id', d.id);
    await qeEdit(cq, `📝 Сохранено как заметка в Диалогах:\n«${String(d.text).replace(/</g, '&lt;')}»`); await answer(); return true;
  }
  if (op === 'cm') {
    const list = [...ctx.cats.map((c: any) => [c.id, `${c.icon ? c.icon + ' ' : ''}${c.name}`]), ...Object.entries(QE_BUILTIN)];
    const rows: any[] = []; for (let i = 0; i < list.length; i += 2) rows.push(list.slice(i, i + 2).map(([id, l]: any) => ({ text: String(l).slice(0, 30), callback_data: `qe_c:${d.id}:${id}` })));
    await qeEdit(cq, qeCardText(d, ctx, '🏷 <b>Выберите категорию</b>'), { inline_keyboard: rows }); await answer(); return true;
  }
  if (op === 'wm') {
    const rows = myWallets(ctx.wallets).map((w: any) => [{ text: `${w.icon || '💰'} ${w.name}${(w.currency || 'UZS') === 'USD' ? ' ($)' : ''}`.slice(0, 40), callback_data: `qe_w:${d.id}:${w.id}` }]);
    await qeEdit(cq, qeCardText(d, ctx, '👛 <b>Из какого кошелька?</b>'), { inline_keyboard: rows }); await answer(); return true;
  }
  if (op === 'c' || op === 'w') {
    const p = { ...d.proposal, [op === 'c' ? 'cat' : 'wallet']: arg };
    if (op === 'w') p.currency = (qeWallet(ctx, arg).currency || 'UZS');
    await supabase.from('mm_bot_drafts').update({ proposal: p }).eq('id', d.id);
    d.proposal = p;
    await qeEdit(cq, qeCardText(d, ctx), qeKeyboard(d.id)); await answer('Изменено'); return true;
  }
  if (op === 'ok') {
    const p = d.proposal;
    const today = new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);
    const { data: k, error } = await supabase.from('kassa').insert({
      company_id: d.company_id, wallet: p.wallet, type: 'expense', date: today, category: p.cat, description: d.text, amount: p.amount,
    }).select().single();
    if (error || !k) { await answer('Не удалось записать: ' + (error?.message || ''), true); return true; }
    await supabase.from('mm_bot_drafts').update({ status: 'saved', kassa_id: k.id }).eq('id', d.id);
    // общий расход — доли остальных по процентам (с даты старта долей; доллары — по курсу из настроек)
    const usd = (qeWallet(ctx, p.wallet).currency || 'UZS') === 'USD';
    const { data: sh } = await supabase.rpc('mm_share_shared_expense', { p_kassa_id: k.id, p_rate: usd ? (ctx.usdRate || null) : null });
    const shareNote = Array.isArray(sh) && sh.length ? '\nОбщий расход — разделён по долям.' : '';
    await qeEdit(cq, qeCardText(d, ctx, '✅ <b>Записано в кассу</b>') + shareNote, { inline_keyboard: [[{ text: '↩ Отменить', callback_data: `qe_undo:${d.id}` }]] });
    await answer('Записано'); return true;
  }
  await answer(); return true;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('ok');
  // Пробный разбор быстрой записи (без Telegram, без записи): ?mode=qe_test + x-cron-secret,
  // тело {texts:[...]} → как ИИ и правила поняли каждое сообщение.
  const reqUrl = new URL(req.url);
  // Повторный разбор уже полученного файла документа (без Telegram-сообщений): ?mode=doc_replay + x-cron-secret,
  // тело {path, kontragent_id} — файл из «Входящие/Бот» читается заново и раскладывается по записям mm_doc_requests.
  if (reqUrl.searchParams.get('mode') === 'doc_replay') {
    if (!CRON_SECRET || req.headers.get('x-cron-secret') !== CRON_SECRET) return new Response('Unauthorized', { status: 401 });
    const b = await req.json();
    const rd = await (await fetch(`${SUPABASE_URL}/functions/v1/mm-docs?mode=read&path=${encodeURIComponent(b.path)}`, { method: 'POST', headers: { 'x-cron-secret': CRON_SECRET } })).json();
    const co = (await supabase.from('kontragenty').select('company_id').eq('id', b.kontragent_id).single()).data?.company_id;
    const res = await docIntakeFile(b.path, rd.documents || [], b.kontragent_id, co);
    return Response.json({ ok: true, documents: (rd.documents || []).map((d: any) => [d.doc_type, d.side, d.plates, d.vin, d.number]), attached: res });
  }
  if (reqUrl.searchParams.get('mode') === 'qe_test') {
    if (req.headers.get('x-cron-secret') !== Deno.env.get('CRON_SECRET')) return new Response('Unauthorized', { status: 401 });
    const body = await req.json().catch(() => ({}));
    const companyId = await getAdminCompanyId();
    const ctx = await qeContext(companyId!);
    const out: any[] = [];
    for (const t of (body.texts || []) as string[]) {
      let ai: any = null, err = '';
      const t0 = Date.now();
      try { ai = /\d/.test(t) ? await aiParseQuickExpense(t, ctx.cats, ctx.wallets, anthropic) : 'note (без цифр)'; } catch (e: any) { err = e?.message || String(e); }
      out.push({ text: t, ai, ms: Date.now() - t0, err, rules: parseQuickExpense(t, ctx.cats, ctx.wallets) });
    }
    return Response.json(out);
  }

  let update: any;
  try {
    update = await req.json();
  } catch {
    return new Response('ok');
  }

  // --- Нажатие inline-кнопки (выбор машины для сообщения, или чекбокс задачи) ---
  if (update.callback_query) {
    const cq = update.callback_query;
    if (await qeCallback(cq)) return new Response('ok');
    const chatId: number = cq.message.chat.id;
    const dnoneM = /^dnone:([0-9a-f-]+)$/.exec(cq.data || '');
    if (dnoneM) { await docRequestDecline(cq, dnoneM[1]); return new Response('ok'); }
    const docvehM = /^docveh:([0-9a-f-]+):([0-9a-f-]+)$/.exec(cq.data || '');
    const taskM = /^task_toggle:([0-9a-f-]+)$/.exec(cq.data || '');
    const cardM = /^fleetcard:(brief|full):([0-9a-f-]+)$/.exec(cq.data || '');
    if (docvehM) {
      const [, msgId, fleetId] = docvehM;
      const { data: fleet } = await supabase.from('fleet').select('label').eq('id', fleetId).single();
      await supabase.from('driver_messages').update({ fleet_id: fleetId }).eq('id', msgId);
      await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Принято' });
      await sendMessage(chatId, `✅ Сообщение принято по машине ${fleet?.label || ''} и передано диспетчеру.`);
    } else if (taskM) {
      await toggleTaskAndRerender(chatId, cq.message.message_id, taskM[1]);
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
    } else if (cq.data === 'task_skip_theme') {
      // "Без темы" — тема становится самой датой создания, решение пользователя
      // 2026-08-11 ("если тему не пишем, то тема будет дата создания задачи").
      // Сам тапнутый вопрос ("Пришлите тему...") удаляем сразу — он свою роль
      // выполнил, копиться в чате незачем (решение пользователя 2026-08-11).
      await tg('deleteMessage', { chat_id: chatId, message_id: cq.message.message_id });
      const { data: ownerRow } = await supabase.from('owner_notify').select('id').eq('chat_id', chatId).maybeSingle();
      if (ownerRow) {
        const theme = fmtDate(new Date().toISOString().slice(0, 10));
        await supabase.from('owner_notify').update({ pending_query: 'task_items', pending_task_theme: theme }).eq('id', ownerRow.id);
        await sendTrackedPrompt(ownerRow.id, chatId, `Тема «${theme}» — теперь пришлите задачи (каждая с новой строки).`, adminKeyboard);
      }
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
    } else if (cq.data === 'task_menu_new') {
      // Подменю "Задачи и заметки" (2026-08-11) — разводит "добавить пачку" и
      // "посмотреть текущие" по разным нажатиям, вместо того чтобы каждый раз
      // при заходе в раздел заново присылать все открытые чек-листы.
      await tg('deleteMessage', { chat_id: chatId, message_id: cq.message.message_id });
      const { data: ownerRow } = await supabase.from('owner_notify').select('id').eq('chat_id', chatId).maybeSingle();
      if (ownerRow) {
        await supabase.from('owner_notify').update({ pending_query: 'task_theme' }).eq('id', ownerRow.id);
        await sendTrackedPrompt(ownerRow.id, chatId, 'Пришлите тему следующим сообщением, или пропустите:',
          { inline_keyboard: [[{ text: '⏭ Без темы', callback_data: 'task_skip_theme' }]] });
      }
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
    } else if (cq.data === 'task_menu_view') {
      await tg('deleteMessage', { chat_id: chatId, message_id: cq.message.message_id });
      const adminCompanyId = await getAdminCompanyId();
      if (adminCompanyId) await sendTaskLists(chatId, adminCompanyId);
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
    } else if (cardM) {
      const [, variant, fleetId] = cardM;
      const text = variant === 'brief' ? await getFleetCardTextBrief(fleetId) : await getFleetCardTextFull(fleetId);
      await sendMessage(chatId, text, adminKeyboard);
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
    } else {
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
    }
    return new Response('ok');
  }

  const message = update.message;
  if (!message) return new Response('ok');

  const chatId: number = message.chat.id;
  const username: string | null = message.from?.username ?? null;
  const text: string = (message.text || message.caption || '').trim();

  // --- Владелец платформы (уже привязан через /admin_link) — админ-меню по
  // запросу вместо сводки. Проверяем раньше обычной привязки контрагента: чат
  // владельца никогда не встретится в telegram_links, но так явнее по смыслу.
  const { data: ownerRow } = await supabase
    .from('owner_notify')
    .select('id, pending_query, pending_task_theme, pending_prompt_msg_id')
    .eq('chat_id', chatId)
    .maybeSingle();

  if (ownerRow) {
    const adminCompanyId = await getAdminCompanyId();
    if (!adminCompanyId) {
      await sendMessage(chatId, 'Не удалось определить компанию владельца (account_type=admin). Обратитесь к разработчику.', adminKeyboard);
      return new Response('ok');
    }

    // Любое новое сообщение владельца "закрывает" предыдущий служебный вопрос
    // бота — либо это ответ на него, либо он передумал и нажал другую кнопку;
    // в обоих случаях вопрос больше не нужен в чате.
    if (ownerRow.pending_prompt_msg_id) {
      await tg('deleteMessage', { chat_id: chatId, message_id: ownerRow.pending_prompt_msg_id });
      await supabase.from('owner_notify').update({ pending_prompt_msg_id: null }).eq('id', ownerRow.id);
    }

    if (ownerRow.pending_query === 'task_theme' && text) {
      await supabase.from('owner_notify').update({ pending_query: 'task_items', pending_task_theme: text }).eq('id', ownerRow.id);
      await sendTrackedPrompt(ownerRow.id, chatId, `Тема «${text}» — теперь пришлите задачи (каждая с новой строки).`, adminKeyboard);
      return new Response('ok');
    }
    if (ownerRow.pending_query === 'task_items' && text) {
      const theme = ownerRow.pending_task_theme || text;
      await supabase.from('owner_notify').update({ pending_query: null, pending_task_theme: null }).eq('id', ownerRow.id);
      const items = text.split('\n').map((l) => l.trim()).filter(Boolean);
      if (!items.length) {
        await sendMessage(chatId, 'Не нашёл ни одной задачи в сообщении — попробуйте ещё раз.', adminKeyboard);
        return new Response('ok');
      }
      const { data: list, error: listErr } = await supabase.from('owner_task_lists')
        .insert({ company_id: adminCompanyId, theme }).select().single();
      if (listErr || !list) {
        await sendMessage(chatId, 'Не удалось сохранить задачи, попробуйте ещё раз.', adminKeyboard);
        return new Response('ok');
      }
      await supabase.from('owner_tasks')
        .insert(items.map((t) => ({ list_id: list.id, company_id: adminCompanyId, text: t })));
      // Только подтверждение в чате (решение пользователя 2026-08-11) — сам
      // чек-лист сразу не присылаем, чтобы не копился в переписке; смотреть его
      // отдельно через "📝 Задачи и заметки" → "👀 Посмотреть задачи".
      await sendMessage(chatId, `✅ Пачка задач «${list.theme}» сохранена.`, adminKeyboard);
      return new Response('ok');
    }

    if (ownerRow.pending_query === 'kontragent' && text) {
      await supabase.from('owner_notify').update({ pending_query: null }).eq('id', ownerRow.id);
      const matches = await findKontragenty(adminCompanyId, text);
      if (!matches.length) {
        await sendMessage(chatId, `Контрагент по запросу «${text}» не найден.`, adminKeyboard);
      } else if (matches.length > 1) {
        await sendMessage(chatId, `Найдено несколько совпадений, уточните запрос:\n${matches.map((k) => `• ${k.name}`).join('\n')}`, adminKeyboard);
      } else {
        await sendMessage(chatId, await getKontragentSummaryText(matches[0].id, matches[0].name), adminKeyboard);
      }
      return new Response('ok');
    }
    if (ownerRow.pending_query === 'fleet' && text) {
      await supabase.from('owner_notify').update({ pending_query: null }).eq('id', ownerRow.id);
      const matches = await findFleet(adminCompanyId, text);
      if (!matches.length) {
        await sendMessage(chatId, `ПС по запросу «${text}» не найдено.`, adminKeyboard);
      } else if (matches.length > 1) {
        await sendMessage(chatId, `Найдено несколько совпадений, уточните запрос:\n${matches.map((f) => `• ${f.label}`).join('\n')}`, adminKeyboard);
      } else {
        await tg('sendMessage', {
          chat_id: chatId, text: `🚛 <b>${matches[0].label}</b> — выберите вариант карточки:`, parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [
            [{ text: '📤 Краткая — заказчику', callback_data: `fleetcard:brief:${matches[0].id}` }],
            [{ text: '📋 Подробная — для себя', callback_data: `fleetcard:full:${matches[0].id}` }],
          ] },
        });
      }
      return new Response('ok');
    }

    if (text === BTN_ADMIN_KASSA) {
      await sendMessage(chatId, await getKassaSummaryText(adminCompanyId), adminKeyboard);
      return new Response('ok');
    }
    if (text === BTN_ADMIN_KONTRAGENTY) {
      await supabase.from('owner_notify').update({ pending_query: 'kontragent' }).eq('id', ownerRow.id);
      await sendTrackedPrompt(ownerRow.id, chatId, 'Введите имя контрагента (можно часть имени):', adminKeyboard);
      return new Response('ok');
    }
    if (text === BTN_ADMIN_TIRDOZV) {
      await sendMessage(chatId, await getTirDozvSummaryText(adminCompanyId), adminKeyboard);
      return new Response('ok');
    }
    if (text === BTN_ADMIN_DEADLINES) {
      await sendMessage(chatId, await getDeadlinesSummaryText(adminCompanyId), adminKeyboard);
      return new Response('ok');
    }
    if (text === BTN_ADMIN_DIALOGS) {
      await sendMessage(chatId, await getRecentDialogsText(adminCompanyId), adminKeyboard);
      return new Response('ok');
    }
    if (text === BTN_ADMIN_FLEET) {
      await supabase.from('owner_notify').update({ pending_query: 'fleet' }).eq('id', ownerRow.id);
      await sendTrackedPrompt(ownerRow.id, chatId, 'Введите позывной/метку ПС (можно часть):', adminKeyboard);
      return new Response('ok');
    }
    if (text === BTN_ADMIN_TASKS) {
      // Развилка (решение пользователя 2026-08-11): раньше каждое нажатие сразу
      // и присылало все открытые чек-листы, и просило тему для новой пачки —
      // неудобно, если просто хотели глянуть, что ещё не сделано.
      await sendTrackedPrompt(ownerRow.id, chatId, 'Что нужно?', { inline_keyboard: [
        [{ text: '➕ Новая пачка задач', callback_data: 'task_menu_new' }],
        [{ text: '👀 Посмотреть задачи', callback_data: 'task_menu_view' }],
      ] });
      return new Response('ok');
    }

    // Свободное сообщение (не кнопка, не ответ на запрос поиска/темы задач) —
    // заметка на ходу, уходит в "Диалоги" (driver_messages), как и сообщения
    // контрагентов, помечена как от директора — решение пользователя 2026-08-11.
    const ownerHasPhoto = Array.isArray(message.photo) && message.photo.length > 0;
    const ownerHasVoice = !!message.voice;
    // сообщение с суммой — предложить запись расхода (шаг 7); без суммы — заметка, как раньше
    if (text && !ownerHasPhoto && !ownerHasVoice && await qeTryPropose(chatId, adminCompanyId, text)) return new Response('ok');
    if (text || ownerHasPhoto || ownerHasVoice) {
      let photoPath: string | null = null;
      let voicePath: string | null = null;
      if (ownerHasPhoto) {
        const best = message.photo[message.photo.length - 1];
        photoPath = await relayTelegramFile(best.file_id, adminCompanyId);
      }
      if (ownerHasVoice) {
        voicePath = await relayTelegramFile(message.voice.file_id, adminCompanyId);
      }
      await createDriverMessage({
        companyId: adminCompanyId, telegramLinkId: null, fleetId: null,
        messageText: text ? `📝 Заметка (директор): ${text}` : '📝 Заметка (директор)',
        photoPath, voicePath,
      });
      await sendTrackedPrompt(ownerRow.id, chatId, '📝 Заметка сохранена в Диалогах.', adminKeyboard);
      return new Response('ok');
    }

    await sendTrackedPrompt(ownerRow.id, chatId, 'Выберите, что посмотреть:', adminKeyboard);
    return new Response('ok');
  }

  // Уже привязан?
  const { data: existingLink } = await supabase
    .from('telegram_links')
    .select('id, kontragent_id, company_id, kontragenty(name, type)')
    .eq('telegram_user_id', chatId)
    .eq('active', true)
    .maybeSingle();

  if (existingLink) {
    const kgId = (existingLink as any).kontragent_id;
    const companyId = (existingLink as any).company_id;
    const linkId = (existingLink as any).id;
    const kgType = (existingLink as any).kontragenty?.type;
    const isFullAccess = hasFullAccess(kgType);
    const kb = keyboardFor(kgType);

    if (text === BTN_BALANCE || (message.text && /баланс/i.test(text))) {
      if (!isFullAccess) {
        await sendMessage(chatId, 'Финансовая информация доступна только арендаторам и собственникам. Если у вас вопрос по балансу — обратитесь к диспетчеру лично.', kb);
        return new Response('ok');
      }
      const bal = await getBalance(kgId);
      const label = bal < 0 ? `Долг: ${fmtN(-bal)} сум` : bal > 0 ? `Переплата: ${fmtN(bal)} сум` : 'Баланс: 0';
      await sendMessage(chatId, `💰 <b>${label}</b>`, kb);
      return new Response('ok');
    }
    if (text === BTN_OPS || (message.text && /операци/i.test(text))) {
      if (!isFullAccess) {
        await sendMessage(chatId, 'Акт сверки через бот доступен только арендаторам и собственникам. Для полного акта сверки обратитесь к диспетчеру лично.', kb);
        return new Response('ok');
      }
      const opsText = await getLastOperationsText(kgId);
      await sendMessage(chatId, `📊 <b>Последние операции:</b>\n${opsText}`, kb);
      return new Response('ok');
    }
    if (text === BTN_DOCS || (message.text && /документ/i.test(text))) {
      const personalText = await getPersonalDocsText(kgId);
      const docsText = isFullAccess
        ? `🚚 <b>Документы на машину:</b>\n${await getDocumentsText(kgId)}\n\n🪪 <b>Личные документы:</b>\n${personalText}`
        : `🪪 <b>Личные документы:</b>\n${personalText}`;
      await sendMessage(chatId, docsText, kb);
      return new Response('ok');
    }

    // --- Фото/файл документа по открытому запросу (mm_doc_requests) — бот распознаёт сам ---
    try { if (await docRequestIntake(message, kgId, (existingLink as any).kontragenty?.name || '', chatId, companyId)) return new Response('ok'); }
    catch (e) { console.error('docRequestIntake', e); }

    // --- Произвольное сообщение: текст, фото или голос ---
    const hasPhoto = Array.isArray(message.photo) && message.photo.length > 0;
    const hasVoice = !!message.voice;
    if (!hasPhoto && !hasVoice && !text) {
      await sendMessage(chatId, 'Выберите действие ниже.', kb);
      return new Response('ok');
    }

    let photoPath: string | null = null;
    let voicePath: string | null = null;
    if (hasPhoto) {
      const best = message.photo[message.photo.length - 1]; // самое большое разрешение — последнее в массиве
      photoPath = await relayTelegramFile(best.file_id, companyId);
    }
    if (hasVoice) {
      voicePath = await relayTelegramFile(message.voice.file_id, companyId);
    }

    const fleetList = await getKgFleets(kgId);

    if (fleetList.length > 1) {
      // Сохраняем сообщение сразу (fleet_id пока пуст), спрашиваем какая машина
      const { data: dm } = await createDriverMessage({
        companyId, telegramLinkId: linkId, fleetId: null,
        messageText: text || null, photoPath, voicePath,
      });
      if (dm) {
        await tg('sendMessage', {
          chat_id: chatId,
          text: 'По какой машине это сообщение?',
          reply_markup: {
            inline_keyboard: fleetList.map((f: any) => [{ text: f.label, callback_data: `docveh:${dm.id}:${f.id}` }]),
          },
        });
      }
    } else {
      await createDriverMessage({
        companyId, telegramLinkId: linkId, fleetId: fleetList[0]?.id || null,
        messageText: text || null, photoPath, voicePath,
      });
      await sendMessage(chatId, '✅ Сообщение получено и передано диспетчеру.', kb);
    }
    return new Response('ok');
  }

  if (!message.text) return new Response('ok');

  // Привязка ЛИЧНОГО Telegram владельца платформы — команда /admin_link <код>,
  // код разовый, задаётся секретом функции (не виден в коде/git). Если код совпал —
  // запоминаем chat_id в owner_notify, чтобы бэкап-функция знала, кому слать
  // уведомления об успехе/сбое бэкапа (решение пользователя 2026-08-10).
  if (OWNER_LINK_CODE && text === `/admin_link ${OWNER_LINK_CODE}`) {
    await supabase.from('owner_notify').upsert(
      { chat_id: chatId, telegram_username: username, linked_at: new Date().toISOString() },
      { onConflict: 'chat_id' }
    );
    await sendMessage(chatId, '✅ Готово! Этот чат привязан для уведомлений о резервных копиях.');
    return new Response('ok');
  }

  if (text === '/start') {
    await sendMessage(chatId,
      'Здравствуйте! Пришлите, пожалуйста, код привязки, который вам дал диспетчер в приложении MM Transport.');
    return new Response('ok');
  }

  // Пробуем воспринять текст как код привязки
  const code = text.replace(/^\/start\s+/, '');
  const { data: linkRow, error: linkErr } = await supabase
    .from('telegram_links')
    .select('id, kontragent_id, company_id')
    .eq('link_code', code)
    .is('telegram_user_id', null)
    .maybeSingle();

  if (linkErr || !linkRow) {
    await sendMessage(chatId,
      'Код не найден или уже использован. Проверьте код в приложении (Контрагент → Telegram) и пришлите его ещё раз.');
    return new Response('ok');
  }

  // Проверяем: контрагент должен иметь отношение хотя бы к одному активному ПС —
  // либо как ответственное лицо (Арендатор/Собственник), либо как фактический
  // водитель (Наёмный водитель, через fleet.driver_id) — решение пользователя
  // 2026-07-21.
  const fleetRows = await getKgFleets(linkRow.kontragent_id);

  if (!fleetRows || fleetRows.length === 0) {
    await sendMessage(chatId,
      'Этот код привязан к контрагенту, за которым не закреплён ни один подвижной состав. Диалог с ботом доступен только ответственным лицам или назначенным водителям ПС — обратитесь к диспетчеру.');
    return new Response('ok');
  }

  const { data: kg } = await supabase
    .from('kontragenty')
    .select('name, type')
    .eq('id', linkRow.kontragent_id)
    .single();

  await supabase
    .from('telegram_links')
    .update({ telegram_user_id: chatId, telegram_username: username, linked_at: new Date().toISOString() })
    .eq('id', linkRow.id);

  const vehicles = fleetRows.map((f: any) => f.label).join(', ');
  await sendMessage(chatId,
    `Готово! Вы подключены как <b>${kg?.name || ''}</b>.\nЗакреплённый подвижной состав: ${vehicles}`, keyboardFor(kg?.type));
  return new Response('ok');
});
