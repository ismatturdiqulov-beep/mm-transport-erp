// ММ: документы на Яндекс Диске (папка приложения app:/ — та же, куда пишутся бэкапы; остальной диск
// боту недоступен). Шаг 1 (2026-12-13): создать структуру папок и показать, где она на диске.
// Вызов только с x-cron-secret (как остальные служебные функции; деплой с --no-verify-jwt).
const YANDEX_DISK_TOKEN = Deno.env.get('YANDEX_DISK_TOKEN')!;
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
