// ММ: документы на Яндекс Диске (папка приложения app:/ — та же, куда пишутся бэкапы; остальной диск
// боту недоступен). Шаг 1 (2026-12-13): создать структуру папок и показать, где она на диске.
// Вызов только с x-cron-secret (как остальные служебные функции; деплой с --no-verify-jwt).
import Anthropic from 'npm:@anthropic-ai/sdk';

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
async function list(path: string) {
  const r = await ya(`?path=${encodeURIComponent(path)}&limit=1000&fields=path,_embedded.items.name,_embedded.items.type,_embedded.items.size,_embedded.items.path`);
  if (!r.ok) throw new Error(`list ${path}: ${r.status} ${await r.text()}`);
  return await r.json();
}

Deno.serve(async (req) => {
  if (!CRON_SECRET || req.headers.get('x-cron-secret') !== CRON_SECRET) return new Response('Unauthorized', { status: 401 });
  const url = new URL(req.url);
  const mode = url.searchParams.get('mode') || 'init';
  try {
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
      const r = await ya(`/download?path=${encodeURIComponent(p)}`);
      if (!r.ok) throw new Error(`download ${p}: ${r.status} ${await r.text()}`);
      const f = await fetch((await r.json()).href);
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (bytes.length > 20_000_000) return Response.json({ ok: false, error: 'файл больше 20 МБ' });
      const info = await readDoc(bytes, p.split('/').pop() || '', f.headers.get('content-type') || '');
      return Response.json({ ok: true, path: p, ...info });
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
    return Response.json({ ok: false, error: String((e as Error).message || e) }, { status: 500 });
  }
});
