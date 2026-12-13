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
const MODEL = 'claude-opus-5-5';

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
          number: { type: 'string', description: 'серия и номер документа' },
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
async function readDoc(bytes: Uint8Array, name: string, mime: string) {
  const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(name);
  const block = isPdf
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64(bytes) } }
    : { type: 'image', source: { type: 'base64', media_type: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg', data: b64(bytes) } };
  const resp: any = await (anthropic.messages.create as any)({
    model: MODEL, max_tokens: 4000,
    tool_choice: { type: 'auto' },
    tools: [{ name: 'document_info', description: 'Сведения о документах на изображении.', input_schema: READ_SCHEMA }],
    system: 'Ты читаешь документы транспортной компании в Узбекистане (транспорт и водители). Определи каждый документ на изображении и перепиши поля точно как написано, ничего не придумывай. Даты — YYYY-MM-DD. Если поле не видно — не заполняй. Ответ — только вызов инструмента document_info.',
    messages: [{ role: 'user', content: [block, { type: 'text', text: `Файл: ${name}. Вызови document_info.` }] }],
  }, { timeout: 120000, maxRetries: 1 });
  const call = (resp.content || []).find((b: any) => b.type === 'tool_use');
  return call?.input || { documents: [], note: 'нет ответа' };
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
const siteZone = (p: string) => [DOCS_ROOT + '/Транспорт/', DOCS_ROOT + '/Сотрудники/', SITE_INBOX + '/'].some(z => p.startsWith(z)) && !p.includes('..');
async function readPath(p: string) {
  const r = await ya(`/download?path=${encodeURIComponent(p)}`);
  if (!r.ok) throw new Error(`download ${p}: ${r.status} ${await r.text()}`);
  const f = await fetch((await r.json()).href);
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (bytes.length > 20_000_000) return { documents: [], note: 'файл больше 20 МБ' };
  return await readDoc(bytes, p.split('/').pop() || '', f.headers.get('content-type') || '');
}
async function list(path: string) {
  const r = await ya(`?path=${encodeURIComponent(path)}&limit=1000&fields=path,_embedded.items.name,_embedded.items.type,_embedded.items.size,_embedded.items.path`);
  if (!r.ok) throw new Error(`list ${path}: ${r.status} ${await r.text()}`);
  return await r.json();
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
        await mkdir(DOCS_ROOT + '/Входящие'); await mkdir(SITE_INBOX);
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const path = `${SITE_INBOX}/${stamp}-${crypto.randomUUID().slice(0, 6)}-${name}`;
        const u = await ya(`/upload?path=${encodeURIComponent(path)}&overwrite=false`);
        if (!u.ok) throw new Error(`upload link: ${u.status} ${await u.text()}`);
        const put = await fetch((await u.json()).href, { method: 'PUT', body: bytes });
        if (put.status !== 201 && put.status !== 202) throw new Error(`upload: ${put.status}`);
        const info = url.searchParams.get('read') === '0' ? { documents: [] } : await readDoc(bytes, name, req.headers.get('content-type') || '');
        return J({ ok: true, path, ...info });
      }
      if (mode === 'place') {
        // разложить загруженный файл из «Входящие/Сайт» в папку карточки (без перезаписи: занято → «(2)», «(3)»…)
        const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
        if (!from.startsWith(SITE_INBOX + '/') || from.includes('..')) return J({ ok: false, error: 'только из Входящие/Сайт' }, 400);
        if (!siteZone(to) || to.startsWith(SITE_INBOX)) return J({ ok: false, error: 'только в Транспорт/Сотрудники' }, 400);
        const parts = to.slice(DOCS_ROOT.length + 1).split('/').slice(0, -1);
        let acc = DOCS_ROOT; for (const p of parts) { acc += '/' + p; await mkdir(acc); }
        const dot = to.lastIndexOf('.'), base = dot > to.lastIndexOf('/') ? to.slice(0, dot) : to, ext = dot > to.lastIndexOf('/') ? to.slice(dot) : '';
        for (let n = 1; n <= 20; n++) {
          const cand = n === 1 ? to : `${base} (${n})${ext}`;
          const r = await ya(`/move?from=${encodeURIComponent(from)}&path=${encodeURIComponent(cand)}&overwrite=false`, { method: 'POST' });
          if (r.status === 201 || r.status === 202) return J({ ok: true, to: cand });
          if (r.status !== 409) throw new Error(`move: ${r.status} ${await r.text()}`);
        }
        return J({ ok: false, error: 'слишком много файлов с таким именем' }, 409);
      }
      if (mode === 'trash') {
        // отмена загрузки — только свои файлы из «Входящие/Сайт» (в корзину Яндекса, не навсегда)
        const p = url.searchParams.get('path') || '';
        if (!p.startsWith(SITE_INBOX + '/') || p.includes('..')) return J({ ok: false, error: 'только из Входящие/Сайт' }, 400);
        const r = await ya(`?path=${encodeURIComponent(p)}&permanently=false`, { method: 'DELETE' });
        if (r.status !== 204 && r.status !== 202 && r.status !== 404) throw new Error(`trash: ${r.status}`);
        return J({ ok: true });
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
      return Response.json({ ok: true, path: p, ...(await readPath(p)) });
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
