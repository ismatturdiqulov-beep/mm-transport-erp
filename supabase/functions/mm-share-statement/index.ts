// MM Transport — месячная выписка долей собственников на Р/С (шаг 6г, 2026-12-03).
// 1-го числа (pg_cron) каждому собственнику уходит в Telegram его выписка за прошлый
// месяц: остаток на начало, движения (операции Р/С, передачи, дозволы/ТИР, общие
// расходы), остаток на конец. Ишмуратов/Ниязов — через их привязку к боту (telegram_links
// по карточке контрагента), Исмат — в чат владельца (owner_notify).
// Только компания Исмата (account_type='admin') и только месяцы с даты старта долей.
// Вызов: POST ?mode=run (cron, x-cron-secret) | ?mode=test&month=YYYY-MM (тексты, без отправки).

import { createClient } from 'npm:@supabase/supabase-js@2';

const TELEGRAM_BOT_TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN')!;
const CRON_SECRET = Deno.env.get('CRON_SECRET')!;
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const KIND: Record<string, string> = {
  opening: 'Стартовая доля', kassa: 'Операции по Р/С', transfer: 'Передачи между долями',
  dozv: 'Дозволы', tir: 'ТИР', shared_exp: 'Общие расходы', correction: 'Корректировки', vat: 'НДС (по реестру счёт-фактур)',
};
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const fmt = (n: number) => Math.round(n).toLocaleString('ru-RU').replace(/ /g, ' ');
const sign = (n: number) => (n < 0 ? '−' : '+') + fmt(Math.abs(n));
const dmy = (d: string) => d.slice(8, 10) + '.' + d.slice(5, 7);
const esc = (s: string) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function tg(chatId: number, text: string) {
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
  });
  return r.ok;
}

async function fetchAll(table: string, build: (q: any) => any) {
  const out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(db.from(table).select('*')).order('id').range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}

async function statements(month: string) {
  const { data: co } = await db.from('companies').select('id').eq('account_type', 'admin').single();
  const { data: cs } = await db.from('company_settings').select('shares').eq('company_id', co.id).single();
  const start = cs?.shares?.start;
  const from = month + '-01';
  const d = new Date(from + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1);
  const to = d.toISOString().slice(0, 10); // первое число следующего месяца
  if (!start || to <= start) return { skipped: `доли начинаются с ${start || '—'}`, items: [] };
  const { data: owners } = await db.from('mm_owners').select('*').eq('company_id', co.id).eq('active', true).order('sort_order');
  const alloc = await fetchAll('mm_share_alloc', (q) => q.eq('company_id', co.id).lt('date', to));
  const kassaIds = [...new Set(alloc.filter((a) => a.kassa_id && a.date >= from).map((a) => a.kassa_id))];
  const kassa: Record<string, any> = {};
  for (let i = 0; i < kassaIds.length; i += 200) {
    const { data } = await db.from('kassa').select('id, date, description, to_name, from_name').in('id', kassaIds.slice(i, i + 200));
    for (const k of data || []) kassa[k.id] = k;
  }
  const [y, m] = month.split('-').map(Number);
  const items = [];
  for (const o of owners || []) {
    const mine = alloc.filter((a) => a.owner_id === o.id);
    const open = mine.filter((a) => a.date < from).reduce((s, a) => s + Number(a.amount), 0);
    const inMonth = mine.filter((a) => a.date >= from).sort((a, b) => (a.date < b.date ? -1 : 1));
    const close = open + inMonth.reduce((s, a) => s + Number(a.amount), 0);
    const plus = inMonth.filter((a) => Number(a.amount) > 0).reduce((s, a) => s + Number(a.amount), 0);
    const minus = inMonth.filter((a) => Number(a.amount) < 0).reduce((s, a) => s + Number(a.amount), 0);
    const groups: Record<string, any[]> = {};
    for (const a of inMonth) (groups[a.kind] = groups[a.kind] || []).push(a);
    let text = `🏦 <b>Ваша доля на Р/С MM — ${MONTHS[m - 1]} ${y}</b>\n${esc(o.name)}\n\n` +
      `На начало: <b>${fmt(open)}</b> сум\n➕ пришло: ${fmt(plus)}\n➖ ушло: ${fmt(Math.abs(minus))}\n<b>На конец: ${fmt(close)} сум</b>`;
    for (const [kind, list] of Object.entries(groups)) {
      const sum = list.reduce((s, a) => s + Number(a.amount), 0);
      text += `\n\n<b>${KIND[kind] || kind}</b>: ${sign(sum)}`;
      for (const a of list.slice(0, 25)) {
        const k = a.kassa_id ? kassa[a.kassa_id] : null;
        const what = k ? (k.to_name || k.from_name || k.description || '') : (a.note || '');
        text += `\n${dmy(a.date)} ${sign(Number(a.amount))} ${esc(String(what).slice(0, 60))}`;
      }
      if (list.length > 25) text += `\n… и ещё ${list.length - 25}`;
    }
    if (!inMonth.length) text += '\n\nДвижений за месяц не было.';
    // кому отправить
    let chats: number[] = [];
    if (o.kontragent_id) {
      const { data: link } = await db.from('telegram_links').select('telegram_user_id').eq('kontragent_id', o.kontragent_id)
        .eq('active', true).not('telegram_user_id', 'is', null).maybeSingle();
      if (link) chats = [Number(link.telegram_user_id)];
    }
    if (!chats.length && o.is_main) chats = ((await db.from('owner_notify').select('chat_id')).data || []).map((x: any) => Number(x.chat_id));
    items.push({ owner: o.name, chats, text });
  }
  return { items };
}

// Напоминание о постоянных расходах (шаг 6д): в день оплаты и потом раз в 3 дня, пока
// за месяц не записана оплата (kassa.fixed_ref = '<id>:<YYYY-MM>'). Исмату в чат владельца.
async function fixedReminders(dry: boolean) {
  const now = new Date(Date.now() + 5 * 3600000);
  const month = now.toISOString().slice(0, 7), day = now.getUTCDate();
  const { data: co } = await db.from('companies').select('id').eq('account_type', 'admin').single();
  const { data: cs } = await db.from('company_settings').select('fixed_costs, shares').eq('company_id', co.id).single();
  const due: string[] = [];
  // напоминания — с месяца старта новой схемы (раньше расходы записывались по-старому)
  const start = cs?.shares?.start;
  if (!start || month < String(start).slice(0, 7)) return { due, skipped: 'до старта ' + (start || '—') };
  for (const fc of (cs?.fixed_costs || []) as any[]) {
    if (!fc.day || day < fc.day) continue;
    if ((day - fc.day) % 3 !== 0) continue;           // в день оплаты и каждые 3 дня после
    const { count } = await db.from('kassa').select('id', { count: 'exact', head: true })
      .eq('company_id', co.id).eq('fixed_ref', `${fc.id}:${month}`).eq('cancelled', false);
    if (count) continue;
    due.push(`• ${esc(fc.name)} — ${fmt(Number(fc.amount))} ${fc.currency === 'USD' ? '$' : 'сум'} (до ${fc.day}-го)${day > fc.day ? ' ⏳ просрочено' : ''}`);
  }
  if (!due.length) return { due: [] };
  const text = `📅 <b>Постоянные расходы — пора оплатить</b>\n${due.join('\n')}\n\nСайт → Касса → «Оплатить» (сумма подставится, доли разделятся сами).`;
  if (dry) return { due, text };
  const chats = ((await db.from('owner_notify').select('chat_id')).data || []).map((x: any) => Number(x.chat_id));
  for (const c of chats) await tg(c, text);
  return { due, sent: chats.length };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (req.headers.get('x-cron-secret') !== CRON_SECRET) return new Response('Unauthorized', { status: 401 });
  const url = new URL(req.url);
  const mode = url.searchParams.get('mode') || 'run';
  if (mode === 'fixed' || mode === 'fixed_test') {
    try { return Response.json({ ok: true, ...(await fixedReminders(mode === 'fixed_test')) }); }
    catch (e: any) { return Response.json({ ok: false, error: e?.message || String(e) }, { status: 500 }); }
  }
  let month = url.searchParams.get('month');
  if (!month) { // прошлый месяц по Ташкенту
    const now = new Date(Date.now() + 5 * 3600000);
    now.setUTCDate(1); now.setUTCMonth(now.getUTCMonth() - 1);
    month = now.toISOString().slice(0, 7);
  }
  try {
    const res = await statements(month);
    if (mode === 'test') return Response.json({ ok: true, month, ...res });
    const sent: any[] = [];
    for (const it of res.items) {
      if (!it.chats.length) { sent.push({ owner: it.owner, sent: false, reason: 'нет привязки к боту' }); continue; }
      for (const c of it.chats) sent.push({ owner: it.owner, sent: await tg(c, it.text) });
    }
    return Response.json({ ok: true, month, skipped: (res as any).skipped, sent });
  } catch (e: any) {
    return Response.json({ ok: false, error: e?.message || String(e) }, { status: 500 });
  }
});
