// ММ: документы на Яндекс Диске (папка приложения app:/ — та же, куда пишутся бэкапы; остальной диск
// боту недоступен). Шаг 1 (2026-12-13): создать структуру папок и показать, где она на диске.
// Вызов: x-cron-secret (служебный, все режимы) ИЛИ JWT пользователя сайта — только администратор компании ММ
// (account_type='admin'); ему доступны list/get/upload/place/trash и только внутри Транспорт/Сотрудники/Входящие/Сайт.
// Деплой с --no-verify-jwt (JWT проверяется здесь).
import Anthropic from 'npm:@anthropic-ai/sdk';
import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const supabaseAdmin = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
// Пользователь сайта: только администратор компании ММ (компания с account_type='admin').
async function siteUserAllowed(req: Request): Promise<boolean> {
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!jwt) return false;
  const { data, error } = await supabaseAdmin.auth.getUser(jwt);
  if (error || !data.user) return false;
  const { data: prof } = await supabaseAdmin.from('profiles').select('role, company_id, active').eq('id', data.user.id).single();
  if (!prof || prof.role !== 'company_admin' || prof.active === false) return false;
  const { data: co } = await supabaseAdmin.from('companies').select('account_type').eq('id', prof.company_id).single();
  return co?.account_type === 'admin';
}

const YANDEX_DISK_TOKEN = Deno.env.get('YANDEX_DISK_TOKEN')!;
const anthropic = new Anthropic({ apiKey: Deno.env.get('AK_ANTHROPIC_API_KEY') });
// чтение документов — Sonnet (2026-12-17, решение Исмата: дешевле Opus, для номеров и сроков хватает)
const MODEL = 'claude-sonnet-5-5';
const READ_MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5']; // сравнение качества: service-режим read&model=…

// Распознавание документа (фото/скан/pdf). Один файл может содержать несколько документов
// (техпаспорт тягача + прицепа, паспорт + права…) — возвращаем список.
const DOC_TYPES = ['techpass', 'license_card', 'tir_cert', 'tech_inspection', 'osago', 'dopog_vehicle', 'tachograph_calibration',
  'lease_contract', 'loan_contract', 'passport', 'international_passport', 'driver_license', 'tachograph_card', 'mnp_cert',
  'adr_cert', 'power_of_attorney', 'company_cert', 'other'];
const READ_SCHEMA = {
  type: 'object',
  properties: {
    documents: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          doc_type: { type: 'string', enum: DOC_TYPES, description: 'techpass — свидетельство о регистрации ТС (техпаспорт); license_card — лицензионная карточка на ТС; tir_cert — свидетельство о допущении ТС к перевозке под таможенными печатями; tech_inspection — техосмотр; osago — страховой полис ОСАГО; dopog_vehicle — свидетельство ДОПОГ на ТС; tachograph_calibration — калибровка/проверка тахографа; lease_contract — договор аренды (ижара, с оплатой); loan_contract — договор ссуды (безвозмездное пользование); passport — ID-карта/паспорт гражданина; international_passport — заграничный паспорт; driver_license — водительское удостоверение; tachograph_card — карта водителя тахографа; mnp_cert — сертификат МНП водителя; adr_cert — свидетельство ДОПОГ/ADR водителя; power_of_attorney — доверенность; company_cert — свидетельство о регистрации фирмы; other — другое' },
          side: { type: 'string', enum: ['front', 'back', 'both', 'pages'], description: 'какая сторона/страницы документа на изображении' },
          plates: { type: 'array', items: { type: 'string' }, description: 'госномера ТС как в документе, без пробелов' },
          vin: { type: 'string' },
          person: { type: 'string', description: 'ФИО человека, к которому относится документ (как написано)' },
          pinfl: { type: 'string' },
          number: { type: 'string', description: 'серия и номер документа; для нотариальных договоров (аренда, ссуда, доверенность) — РЕЕСТРОВЫЙ номер нотариальной записи ПОЛНОСТЬЮ: печатная часть + последние цифры, дописанные ручкой (их часто дописывают от руки — обязательно включи; если рукописные цифры не разобрать — допиши «?» и укажи в note), а номер бланка (ASh … TN/SV) — в details.бланк' },
          issued: { type: 'string', description: 'дата выдачи/начала, YYYY-MM-DD' },
          expires: { type: 'string', description: 'срок действия до, YYYY-MM-DD' },
          details: { type: 'object', description: 'прочие важные поля: марка, модель, год, двигатель, мощность, цвет, владелец, масса полная/без нагрузки, стороны договора, категории прав и т.п.' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['doc_type', 'confidence'],
      },
    },
    note: { type: 'string', description: 'если что-то не читается или непонятно — коротко' },
  },
  required: ['documents'],
};
function b64(bytes: Uint8Array) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }
async function readDoc(bytes: Uint8Array, name: string, mime: string, model = MODEL) {
  const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(name);
  const block = isPdf
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64(bytes) } }
    : { type: 'image', source: { type: 'base64', media_type: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg', data: b64(bytes) } };
  const resp: any = await (anthropic.messages.create as any)({
    model, max_tokens: 4000,
    tool_choice: { type: 'auto' },
    tools: [{ name: 'document_info', description: 'Сведения о документах на изображении.', input_schema: READ_SCHEMA }],
    system: 'Ты читаешь документы транспортной компании в Узбекистане (транспорт и водители). Определи каждый документ на изображении и перепиши поля точно как написано, ничего не придумывай. Даты — YYYY-MM-DD. Если поле не видно — не заполняй. Лицевая и оборотная сторона ОДНОГО документа на одном изображении — это один документ (side: both), не два. Ответ — только вызов инструмента document_info.',
    messages: [{ role: 'user', content: [block, { type: 'text', text: `Файл: ${name}. Вызови document_info.` }] }],
  }, { timeout: 120000, maxRetries: 1 });
  const call = (resp.content || []).find((b: any) => b.type === 'tool_use');
  const out = call?.input || { documents: [], note: 'нет ответа' };
  // страховка: «пустой» дубль того же типа (оборот без номера, лица и номеров ТС) — выбрасываем
  const docs = Array.isArray(out.documents) ? out.documents : [];
  const empty = (d: any) => !d.number && !d.person && !d.pinfl && !d.vin && !(d.plates || []).length;
  out.documents = docs.filter((d: any) => !(empty(d) && docs.some((x: any) => x !== d && x.doc_type === d.doc_type && !empty(x))));
  return out;
}
const CRON_SECRET = Deno.env.get('CRON_SECRET');
const API = 'https://cloud-api.yandex.net/v1/disk/resources';

const DOCS_ROOT = 'app:/Документы';
const FOLDERS = ['', '/Входящие', '/Транспорт', '/Сотрудники', '/Контрагенты'];

async function ya(path: string, init: RequestInit = {}) {
  return await fetch(`${API}${path}`, { ...init, headers: { Authorization: `OAuth ${YANDEX_DISK_TOKEN}`, ...(init.headers || {}) } });
}
async function mkdir(path: string): Promise<string> {
  const r = await ya(`?path=${encodeURIComponent(path)}`, { method: 'PUT' });
  if (r.status === 201) return 'создана';
  if (r.status === 409) return 'уже есть';
  throw new Error(`mkdir ${path}: ${r.status} ${await r.text()}`);
}
const SITE_INBOX = DOCS_ROOT + '/Входящие/Сайт';
const BOT_INBOX = DOCS_ROOT + '/Входящие/Бот';
const siteZone = (p: string) => [DOCS_ROOT + '/Транспорт/', DOCS_ROOT + '/Сотрудники/', SITE_INBOX + '/', BOT_INBOX + '/'].some(z => p.startsWith(z)) && !p.includes('..');
const inboxZone = (p: string) => (p.startsWith(SITE_INBOX + '/') || p.startsWith(BOT_INBOX + '/')) && !p.includes('..');
async function saveToInbox(inbox: string, name: string, bytes: Uint8Array) {
  await mkdir(DOCS_ROOT + '/Входящие'); await mkdir(inbox);
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const path = `${inbox}/${stamp}-${crypto.randomUUID().slice(0, 6)}-${name.replace(/[\/\\:*?"<>|]/g, '-').slice(-80)}`;
  const u = await ya(`/upload?path=${encodeURIComponent(path)}&overwrite=false`);
  if (!u.ok) throw new Error(`upload link: ${u.status} ${await u.text()}`);
  const put = await fetch((await u.json()).href, { method: 'PUT', body: bytes });
  if (put.status !== 201 && put.status !== 202) throw new Error(`upload: ${put.status}`);
  return path;
}

// ---- Запросы документов у контрагентов через бота (таблица mm_doc_requests, миграция 0105) ----
const TELEGRAM_BOT_TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN')!;
const REQ_LABEL: Record<string, string> = { tp: 'Техпаспорт', lic: 'Лицензионная карточка', svid: 'Свидетельство о допущении TIR', tech: 'Техосмотр', osago: 'ОСАГО',
  tacho: 'Калибровка тахографа', dopog: 'ДОПОГ', contract: 'Договор', pass: 'Паспорт', dlic: 'Права', inter: 'Загранпаспорт', mnp: 'Сертификат МНП', adr: 'ДОПОГ (водитель)', ptacho: 'Карта тахографа' };
const REQ_NO: Record<string, string> = { tech: 'техосмотра', osago: 'ОСАГО', tp: 'техпаспорта', lic: 'лиценз. карточки', svid: 'свидетельства TIR', tacho: 'калибровки', dopog: 'ДОПОГ' };
const REMIND_EVERY_DAYS = 3, REMIND_MAX = 5;
// каталог — как на сайте (MDOC_CATALOG): обязательные / второстепенные по типу; договор — у «Аренда»
const REQ_CATALOG: Record<string, { req: string[]; sec: string[] }> = {
  'Тягач': { req: ['tp', 'lic', 'osago', 'tech'], sec: ['tacho', 'dopog'] },
  'Полуприцеп': { req: ['tp', 'svid', 'tech'], sec: ['dopog', 'osago'] },
  'Прицеп': { req: ['tp', 'svid', 'tech'], sec: ['dopog', 'osago'] },
  'Фургон': { req: ['tp', 'lic', 'svid', 'osago', 'tech'], sec: ['tacho', 'dopog'] },
  'Легковой': { req: ['tp', 'osago', 'tech'], sec: [] },
};
async function tg(method: string, payload: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  return await r.json();
}
const esc = (x: string) => String(x || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' } as any)[c]);
// одно сообщение на контрагента: все его открытые запросы, по машинам; кнопка «❌ Нет …» на каждый документ
function reqMessage(reqs: any[], reminder: boolean) {
  const byT = new Map<string, any[]>();
  for (const r of reqs) { const k = r.transport?.plate || r.person?.name || '?'; if (!byT.has(k)) byT.set(k, []); byT.get(k)!.push(r); }
  const many = byT.size > 1;
  const kindOf = (r: any) => r.transport ? (/прицеп/i.test(r.transport.type || '') ? 'вашего прицепа' : 'вашей машины') : 'ваших документов';
  let text = reminder ? '🔔 <b>Напоминание.</b> ' : '';
  if (!many) {
    const [plate, rs] = [...byT.entries()][0];
    text += `${reminder ? 'В' : 'Здравствуйте! В'} карточке ${kindOf(rs[0])} <b>${esc(plate)}</b> не хватает документов:\n${rs.map(r => '• ' + REQ_LABEL[r.doc_key]).join('\n')}`;
  } else {
    text += `${reminder ? 'В' : 'Здравствуйте! В'} карточках вашего транспорта не хватает документов:\n${[...byT.entries()].map(([p, rs]) => `<b>${esc(p)}</b>: ${rs.map(r => REQ_LABEL[r.doc_key]).join(', ')}`).join('\n')}`;
  }
  text += '\n\nПришлите, пожалуйста, сюда фото каждого документа (обе стороны). Если документа нет — нажмите кнопку ниже.';
  const buttons = reqs.map(r => [{ text: `❌ Нет ${REQ_NO[r.doc_key] || REQ_LABEL[r.doc_key]}${many ? ' — ' + (r.transport?.plate || r.person?.name || '') : ''}`.slice(0, 60), callback_data: `dnone:${r.id}` }]);
  return { text, reply_markup: { inline_keyboard: buttons } };
}
async function kgChats(kontragentId: string): Promise<number[]> {
  const { data } = await supabaseAdmin.from('telegram_links').select('telegram_user_id').eq('kontragent_id', kontragentId).eq('active', true).not('telegram_user_id', 'is', null);
  return (data || []).map((x: any) => Number(x.telegram_user_id));
}
async function ownerChats(): Promise<number[]> {
  return ((await supabaseAdmin.from('owner_notify').select('chat_id')).data || []).map((x: any) => Number(x.chat_id));
}
async function adminCompanyId() {
  const { data } = await supabaseAdmin.from('companies').select('id').eq('account_type', 'admin').single();
  return data!.id as string;
}
const REQ_SELECT = 'id, kontragent_id, doc_key, status, asked_at, reminders, last_reminded_at, owner_notified_at, transport:transport_id(plate, type), person:person_id(name), kontragent:kontragent_id(name)';
async function readPath(p: string, model = MODEL) {
  const r = await ya(`/download?path=${encodeURIComponent(p)}`);
  if (!r.ok) throw new Error(`download ${p}: ${r.status} ${await r.text()}`);
  const f = await fetch((await r.json()).href);
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (bytes.length > 20_000_000) return { documents: [], note: 'файл больше 20 МБ' };
  return await readDoc(bytes, p.split('/').pop() || '', f.headers.get('content-type') || '', model);
}
async function list(path: string) {
  const r = await ya(`?path=${encodeURIComponent(path)}&limit=1000&fields=path,_embedded.items.name,_embedded.items.type,_embedded.items.size,_embedded.items.path`);
  if (!r.ok) throw new Error(`list ${path}: ${r.status} ${await r.text()}`);
  return await r.json();
}

// плоский список файлов карточек: [{folder:'Транспорт/75M775JA', name}] — сначала одним запросом Яндекса
// (/resources/files), если не вышло — обходом папок
async function docsInventory() {
  const out: { folder: string; name: string }[] = [];
  const re = /\/Документы\/((?:Транспорт|Сотрудники)\/[^/]+)\/([^/]+)$/;
  try {
    for (let offset = 0; offset < 50000; offset += 1000) {
      const r = await ya(`/files?limit=1000&offset=${offset}&fields=items.path,items.name`);
      if (!r.ok) throw new Error(`files: ${r.status}`);
      const items = (await r.json()).items || [];
      for (const i of items) { const m = String(i.path || '').match(re); if (m) out.push({ folder: m[1], name: m[2] }); }
      if (items.length < 1000) break;
    }
    if (out.length) return out;
  } catch (_) { out.length = 0; }
  for (const top of ['Транспорт', 'Сотрудники']) {
    const r = await ya(`?path=${encodeURIComponent(DOCS_ROOT + '/' + top)}&limit=1000&fields=_embedded.items.name,_embedded.items.type`);
    if (r.status === 404) continue;
    if (!r.ok) throw new Error(`list ${top}: ${r.status}`);
    const dirs = ((await r.json())._embedded?.items || []).filter((i: any) => i.type === 'dir').map((i: any) => i.name);
    for (let k = 0; k < dirs.length; k += 8) {
      await Promise.all(dirs.slice(k, k + 8).map(async (d: string) => {
        const s = await ya(`?path=${encodeURIComponent(DOCS_ROOT + '/' + top + '/' + d)}&limit=1000&fields=_embedded.items.name,_embedded.items.type`);
        if (!s.ok) return;
        for (const i of ((await s.json())._embedded?.items || [])) if (i.type === 'file') out.push({ folder: top + '/' + d, name: i.name });
      }));
    }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);
  const mode = url.searchParams.get('mode') || 'init';
  const service = !!CRON_SECRET && req.headers.get('x-cron-secret') === CRON_SECRET;
  const J = (b: unknown, status = 200) => Response.json(b, { status, headers: cors });
  try {
    if (!service) {
      if (!(await siteUserAllowed(req))) return new Response('Unauthorized', { status: 401, headers: cors });
      // сайт: только безопасные режимы и только в своих папках
      if (mode === 'upload') {
        // файл в «Входящие/Сайт» → распознать → вернуть путь и что найдено (в карточку пишет сайт после подтверждения)
        const name = (url.searchParams.get('name') || 'file').replace(/[\/\\:*?"<>|]/g, '-').slice(-80);
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (!bytes.length || bytes.length > 20_000_000) return J({ ok: false, error: 'файл пустой или больше 20 МБ' }, 400);
        const path = await saveToInbox(SITE_INBOX, name, bytes);
        const info = url.searchParams.get('read') === '0' ? { documents: [] } : await readDoc(bytes, name, req.headers.get('content-type') || '');
        return J({ ok: true, path, ...info });
      }
      if (mode === 'place') {
        // разложить загруженный файл из «Входящие/Сайт» в папку карточки (без перезаписи: занято → «(2)», «(3)»…)
        const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
        if (!inboxZone(from)) return J({ ok: false, error: 'только из Входящие/Сайт или Входящие/Бот' }, 400);
        if (!siteZone(to) || to.startsWith(DOCS_ROOT + '/Входящие/')) return J({ ok: false, error: 'только в Транспорт/Сотрудники' }, 400);
        const parts = to.slice(DOCS_ROOT.length + 1).split('/').slice(0, -1);
        let acc = DOCS_ROOT; for (const p of parts) { acc += '/' + p; await mkdir(acc); }
        const dot = to.lastIndexOf('.'), base = dot > to.lastIndexOf('/') ? to.slice(0, dot) : to, ext = dot > to.lastIndexOf('/') ? to.slice(dot) : '';
        for (let n = 1; n <= 20; n++) {
          const cand = n === 1 ? to : `${base} (${n})${ext}`;
          // copy=1 — файл общий для нескольких документов (техпаспорт тягача+прицепа): копия, оригинал остаётся во «Входящих»
          const r = await ya(`/${url.searchParams.get('copy') === '1' ? 'copy' : 'move'}?from=${encodeURIComponent(from)}&path=${encodeURIComponent(cand)}&overwrite=false`, { method: 'POST' });
          if (r.status === 201 || r.status === 202) return J({ ok: true, to: cand });
          if (r.status !== 409) throw new Error(`move: ${r.status} ${await r.text()}`);
        }
        return J({ ok: false, error: 'слишком много файлов с таким именем' }, 409);
      }
      if (mode === 'trash') {
        // отмена загрузки — только свои файлы из «Входящие/Сайт» (в корзину Яндекса, не навсегда)
        const p = url.searchParams.get('path') || '';
        if (!inboxZone(p)) return J({ ok: false, error: 'только из Входящие/Сайт или Входящие/Бот' }, 400);
        const r = await ya(`?path=${encodeURIComponent(p)}&permanently=false`, { method: 'DELETE' });
        if (r.status !== 204 && r.status !== 202 && r.status !== 404) throw new Error(`trash: ${r.status}`);
        return J({ ok: true });
      }
      if (mode === 'inventory') {
        // только ИМЕНА файлов из Транспорт/ и Сотрудники/ (содержимое не читается, ИИ не вызывается) —
        // страница «Недостающие документы» по ним понимает, у какого документа есть скан
        return J({ ok: true, files: await docsInventory() });
      }
      if (mode === 'list' || mode === 'get') {
        const p = url.searchParams.get('path') || '';
        if (!siteZone(p + '/') && !siteZone(p)) return J({ ok: false, error: 'нет доступа к этой папке' }, 400);
        if (mode === 'list') {
          const r = await ya(`?path=${encodeURIComponent(p)}&limit=200&sort=name&fields=_embedded.items.name,_embedded.items.type,_embedded.items.size,_embedded.items.modified`);
          if (r.status === 404) return J({ ok: true, items: [] });
          if (!r.ok) throw new Error(`list: ${r.status}`);
          return J({ ok: true, items: ((await r.json())._embedded?.items || []).filter((i: any) => i.type === 'file') });
        }
        const r = await ya(`/download?path=${encodeURIComponent(p)}`);
        if (!r.ok) throw new Error(`download: ${r.status}`);
        const f = await fetch((await r.json()).href);
        return new Response(f.body, { headers: { ...cors, 'content-type': f.headers.get('content-type') || 'application/octet-stream' } });
      }
      return J({ ok: false, error: 'режим недоступен' }, 400);
    }
    if (mode === 'ingest') {
      // файл от бота → «Входящие/Бот» + распознавание
      const name = url.searchParams.get('name') || 'file';
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (!bytes.length || bytes.length > 20_000_000) return Response.json({ ok: false, error: 'файл пустой или больше 20 МБ' });
      const path = await saveToInbox(BOT_INBOX, name, bytes);
      return Response.json({ ok: true, path, ...(await readDoc(bytes, name, req.headers.get('content-type') || '')) });
    }
    if (mode === 'trash-bot') {
      // бот: фото оказалось не документом — убрать из «Входящие/Бот» (в корзину Яндекса). Только эта папка.
      const p = url.searchParams.get('path') || '';
      if (!p.startsWith(BOT_INBOX + '/') || p.includes('..')) return Response.json({ ok: false, error: 'только Входящие/Бот' }, { status: 400 });
      const r = await ya(`?path=${encodeURIComponent(p)}&permanently=false`, { method: 'DELETE' });
      return Response.json({ ok: r.status === 204 || r.status === 202 || r.status === 404 });
    }
    if (mode === 'req-create') {
      // создать запросы: машины типов types без документов docs, у контрагентов с ботом; dry=1 — только показать
      // docs=tech,osago  types=Полуприцеп,Прицеп  exclude=<id,id>  only=<kontragent_id>  send=1 — разослать
      // docs=tech,osago — конкретные; docs=required — обязательные по каталогу; docs=all — обязательные + второстепенные
      const docsParam = url.searchParams.get('docs') || '';
      const docs = ['required', 'all'].includes(docsParam) ? [] : docsParam.split(',').filter(Boolean);
      const docsFor = (t: any) => {
        if (docs.length) return docs;
        const c = REQ_CATALOG[t.type]; if (!c) return [];
        return [...c.req, ...(t.owner === 'Аренда' ? ['contract'] : []), ...(docsParam === 'all' ? c.sec : [])];
      };
      const types = (url.searchParams.get('types') || '').split(',').filter(Boolean);
      const exclude = new Set((url.searchParams.get('exclude') || '').split(',').filter(Boolean));
      const only = url.searchParams.get('only') || '';
      const dry = url.searchParams.get('dry') === '1';
      const co = await adminCompanyId();
      const today = new Date().toISOString().slice(0, 10);
      const { data: ts } = await supabaseAdmin.from('transport').select('id, plate, type, docs, active, contract_status, resp_kontragent_id, owner, techpass, contract_num, docs_na').eq('company_id', co);
      const { data: open } = await supabaseAdmin.from('mm_doc_requests').select('transport_id, doc_key, status').eq('company_id', co).in('status', ['requested', 'received', 'declined']);
      const has = (t: any, k: string) => {
        const d = t.docs || {};
        if (k === 'osago') return Array.isArray(d.osago) && d.osago.some((o: any) => o && (o.num || o.to));
        if (k === 'tp') return !!((d.tp && d.tp.num) || t.techpass);
        if (k === 'contract') return !!t.contract_num;
        return !!(d[k] && (d[k].num || d[k].to));
      };
      const want: any[] = [];
      for (const t of ts || []) {
        if (t.active === false || ['terminated', 'sold'].includes(t.contract_status) || !t.resp_kontragent_id) continue;
        if (types.length && !types.includes(t.type)) continue;
        if (exclude.has(t.resp_kontragent_id) || (only && t.resp_kontragent_id !== only)) continue;
        for (const k of docsFor(t)) {
          if (has(t, k) || (t.docs_na || {})[k]) continue; // «не предусмотрено» в карточке — не просим
          if ((open || []).some((o: any) => o.transport_id === t.id && o.doc_key === k)) continue;
          want.push({ company_id: co, kontragent_id: t.resp_kontragent_id, transport_id: t.id, doc_key: k, plate: t.plate, type: t.type });
        }
      }
      // только контрагенты, подключённые к боту
      const kgIds = [...new Set(want.map(w => w.kontragent_id))];
      const chats: Record<string, number[]> = {};
      for (const k of kgIds) chats[k] = await kgChats(k);
      const { data: kgs } = await supabaseAdmin.from('kontragenty').select('id, name').in('id', kgIds.length ? kgIds : ['00000000-0000-0000-0000-000000000000']);
      const nameOf = (id: string) => (kgs || []).find((k: any) => k.id === id)?.name || id;
      const report: any[] = [];
      for (const k of kgIds) {
        const rows = want.filter(w => w.kontragent_id === k);
        if (!chats[k].length) { report.push({ kontragent: nameOf(k), skipped: 'нет бота', docs: rows.map(r => r.plate + ' ' + r.doc_key) }); continue; }
        const preview = reqMessage(rows.map((r, i) => ({ ...r, id: 'preview' + i, transport: { plate: r.plate, type: r.type } })), false);
        if (dry) { report.push({ kontragent: nameOf(k), chats: chats[k].length, text: preview.text, buttons: preview.reply_markup.inline_keyboard.map((b: any) => b[0].text) }); continue; }
        const { data: ins, error } = await supabaseAdmin.from('mm_doc_requests').insert(rows.map(({ plate, type, ...r }) => r)).select(REQ_SELECT);
        if (error) { report.push({ kontragent: nameOf(k), error: error.message }); continue; }
        const m = reqMessage(ins!, false);
        let sent = 0;
        for (const c of chats[k]) { const r = await tg('sendMessage', { chat_id: c, text: m.text, parse_mode: 'HTML', reply_markup: m.reply_markup }); if (r.ok) sent++; }
        report.push({ kontragent: nameOf(k), requests: ins!.length, sent });
      }
      return Response.json({ ok: true, dry, report });
    }
    if (mode === 'req-remind') {
      // ежедневно: напоминание через каждые 3 дня, до 5 раз; после 5-го без ответа (ещё через 3 дня) — Исмату
      const now = Date.now(), due = (iso: string) => now - new Date(iso).getTime() >= REMIND_EVERY_DAYS * 86400e3 - 3600e3;
      const { data: reqs } = await supabaseAdmin.from('mm_doc_requests').select(REQ_SELECT).eq('status', 'requested');
      const byKg = new Map<string, any[]>();
      for (const r of reqs || []) { if (!byKg.has(r.kontragent_id)) byKg.set(r.kontragent_id, []); byKg.get(r.kontragent_id)!.push(r); }
      const stale: any[] = [], out: any[] = [];
      for (const [kg, rs] of byKg) {
        const toRemind = rs.filter(r => r.reminders < REMIND_MAX && due(r.last_reminded_at || r.asked_at));
        stale.push(...rs.filter(r => r.reminders >= REMIND_MAX && !r.owner_notified_at && due(r.last_reminded_at || r.asked_at)));
        if (!toRemind.length) continue;
        const m = reqMessage(toRemind, true);
        let sent = 0;
        for (const c of await kgChats(kg)) { const x = await tg('sendMessage', { chat_id: c, text: m.text, parse_mode: 'HTML', reply_markup: m.reply_markup }); if (x.ok) sent++; }
        for (const r of toRemind) await supabaseAdmin.from('mm_doc_requests').update({ reminders: r.reminders + 1, last_reminded_at: new Date().toISOString() }).eq('id', r.id);
        out.push({ kontragent: rs[0].kontragent?.name, reminded: toRemind.length, sent });
      }
      if (stale.length) {
        const text = `📎 <b>Не присылают документы</b> (5 напоминаний без ответа):\n${stale.map(r => `• ${esc(r.kontragent?.name)} — ${REQ_LABEL[r.doc_key]} ${esc(r.transport?.plate || r.person?.name || '')}`).join('\n')}`;
        for (const c of await ownerChats()) await tg('sendMessage', { chat_id: c, text, parse_mode: 'HTML' });
        for (const r of stale) await supabaseAdmin.from('mm_doc_requests').update({ owner_notified_at: new Date().toISOString() }).eq('id', r.id);
      }
      return Response.json({ ok: true, reminded: out, owner_notified: stale.length });
    }
    if (mode === 'init') {
      const res: Record<string, string> = {};
      for (const f of FOLDERS) res[DOCS_ROOT + f] = await mkdir(DOCS_ROOT + f);
      const info = await list(DOCS_ROOT);
      return Response.json({ ok: true, folders: res, disk_path: info.path });
    }
    if (mode === 'list') {
      const p = url.searchParams.get('path') || DOCS_ROOT;
      if (!p.startsWith(DOCS_ROOT)) return Response.json({ ok: false, error: 'только внутри папки документов' }, { status: 400 });
      return Response.json({ ok: true, ...(await list(p)) });
    }
    if (mode === 'move' || mode === 'copy') {
      // разложить файл: from → to (обе внутри папки документов), недостающие папки создаются; без перезаписи
      const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
      if (!from.startsWith(DOCS_ROOT + '/') || !to.startsWith(DOCS_ROOT + '/')) return Response.json({ ok: false, error: 'только внутри папки документов' }, { status: 400 });
      const parts = to.slice(DOCS_ROOT.length + 1).split('/').slice(0, -1);
      let acc = DOCS_ROOT;
      for (const p of parts) { acc += '/' + p; await mkdir(acc); }
      const r = await ya(`/${mode}?from=${encodeURIComponent(from)}&path=${encodeURIComponent(to)}&overwrite=false`, { method: 'POST' });
      if (r.status !== 201 && r.status !== 202) throw new Error(`${mode} ${from} → ${to}: ${r.status} ${await r.text()}`);
      return Response.json({ ok: true, to });
    }
    if (mode === 'read') {
      // распознать документ из папки документов (для разбора «Входящих» и для бота)
      const p = url.searchParams.get('path') || '';
      if (!p.startsWith(DOCS_ROOT + '/')) return Response.json({ ok: false, error: 'только внутри папки документов' }, { status: 400 });
      const m = url.searchParams.get('model') || MODEL;
      if (!READ_MODELS.includes(m)) return Response.json({ ok: false, error: 'model' }, { status: 400 });
      return Response.json({ ok: true, path: p, model: m, ...(await readPath(p, m)) });
    }
    if (mode === 'get') {
      // скачать файл (для разбора документов) — только внутри папки документов
      const p = url.searchParams.get('path') || '';
      if (!p.startsWith(DOCS_ROOT + '/')) return Response.json({ ok: false, error: 'только внутри папки документов' }, { status: 400 });
      const r = await ya(`/download?path=${encodeURIComponent(p)}`);
      if (!r.ok) throw new Error(`download ${p}: ${r.status} ${await r.text()}`);
      const { href } = await r.json();
      const f = await fetch(href);
      if (!f.ok) throw new Error(`download ${p}: ${f.status}`);
      return new Response(f.body, { headers: { 'content-type': f.headers.get('content-type') || 'application/octet-stream' } });
    }
    return Response.json({ ok: false, error: 'неизвестный режим' }, { status: 400 });
  } catch (e) {
    return Response.json({ ok: false, error: String((e as Error).message || e) }, { status: 500, headers: cors });
  }
});
