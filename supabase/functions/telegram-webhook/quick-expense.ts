// Быстрая запись расхода из сообщения боту (шаг 7, 2026-12-03). Разбор ПО ПРАВИЛАМ, без
// ИИ: сумма, валюта, категория по словам, кошелёк по словам. Если суммы нет — null
// (сообщение остаётся заметкой, как раньше). Любое поле Исмат исправит кнопкой.

export type Wallet = { id: string; name: string; currency?: string; active?: boolean };
export type Cat = { id: string; name: string; hidden?: boolean };
export type Proposal = { amount: number; currency: 'UZS' | 'USD'; wallet: string; cat: string };

// Встроенные категории — ключевые слова (корни, без учёта регистра)
const BUILTIN: [string, RegExp][] = [
  ['fuel', /заправ|топлив|бензин|дизел|солярк|(?<![а-яё])газ(?![а-яё])|метан|пропан/i],
  ['repair', /запчаст|ремонт|шин[аыу]?(?![а-яё])|покрышк|масл|аккумулятор|(?<![а-яё])акб(?![а-яё])|фильтр|(?<![а-яё])сто(?![а-яё])|автосервис/i],
  ['tax', /налог|ндфл|(?<![а-яё])есп(?![а-яё])|пеня/i],
  ['comm', /связь|телефон|мобильн|симк/i],
  ['salary', /зарплат|(?<![а-яё])зп(?![а-яё])|оклад|аванс водит/i],
  ['office', /канцеляр|офисн|бумаг|принтер|картридж/i],
];
// Свои категории Исмата — ключевые слова по их id (если такие категории есть)
const MINE: [string, RegExp][] = [
  ['acc_salary', /бухгалтер/i],
  ['office_rent', /аренд[аы]?\s*(помещ|офис)|офис.*аренд|интернет|свет|электр|коммунал/i],
  ['invest', /инвест|вложи|вложен|проект/i],
  ['bank_service', /обслуживан.*сч[её]т/i],
];

export function parseAmount(text: string): { amount: number; currency: 'UZS' | 'USD' } | null {
  const t = text.replace(/ /g, ' ');
  // \b в JS работает только для латиницы — для русских слов границы через (?<!…)/(?!…)
  const usd = /\$|(?<![а-яё])дол|\busd\b|бакс/i.test(t);
  // «1,2 млн», «1.5 млн», «500 тыс», «500к», «500 000», «500000», «150$»
  const m = t.match(/(\d+(?:[.,]\d+)?)\s*(млн|миллион|тыс|тысяч|к(?![а-яё])|k\b)/i)
    || t.match(/(\d{1,3}(?:[  ]\d{3})+|\d+(?:[.,]\d+)?)/);
  if (!m) return null;
  let n = parseFloat(m[1].replace(/[  ]/g, '').replace(',', '.'));
  const mult = (m[2] || '').toLowerCase();
  if (/млн|миллион/.test(mult)) n *= 1e6;
  else if (/тыс|тысяч|^к$|^k$/.test(mult)) n *= 1e3;
  if (!(n > 0)) return null;
  // без валюты и меньше 1000 — скорее всего не сумма в сумах («в 10:00», «2 шины»)
  if (!usd && n < 1000) return null;
  return { amount: usd ? Math.round(n * 100) / 100 : Math.round(n), currency: usd ? 'USD' : 'UZS' };
}

export function guessCat(text: string, cats: Cat[]): string {
  const mine = new Set(cats.filter((c) => !c.hidden).map((c) => c.id));
  for (const [id, re] of MINE) if (mine.has(id) && re.test(text)) return id;
  // своя категория по слову из названия (≥ 5 букв)
  const low = text.toLowerCase();
  for (const c of cats.filter((c) => !c.hidden)) {
    for (const w of c.name.toLowerCase().split(/[^а-яёa-z]+/)) if (w.length >= 5 && low.includes(w.slice(0, 5))) return c.id;
  }
  for (const [id, re] of BUILTIN) if (re.test(text)) return id;
  return mine.has('own') ? 'own' : 'other';
}

// Только кошельки Исмата: наличные, пластик, долларовые. Р/С через бота не пишется.
export function myWallets(wallets: Wallet[]): Wallet[] {
  return wallets.filter((w) => w.active !== false && w.id !== 'bank' && !/р\/?с|расч|минтранс|aircuz|асмап/i.test(w.name));
}

export function guessWallet(text: string, wallets: Wallet[], currency: 'UZS' | 'USD'): string {
  const mine = myWallets(wallets);
  if (currency === 'USD') return (mine.find((w) => (w.currency || 'UZS') === 'USD') || {} as Wallet).id || '';
  const uzs = mine.filter((w) => (w.currency || 'UZS') === 'UZS');
  if (/карт|пластик|картага/i.test(text)) { const c = uzs.find((w) => /карт|пластик/i.test(w.name) || w.id === 'card'); if (c) return c.id; }
  return (uzs.find((w) => w.id === 'cash') || uzs[0] || {} as Wallet).id || '';
}

// ---- Разбор ИИ (решение Исмата 2026-12-03: «лучше чтобы ИИ распознавал») ----
// Claude Haiku 5.5 через инструмент record_expense. Ответ проверяется кодом: категория и
// кошелёк — только из разрешённых списков, сумма > 0. Ошибка/таймаут ИИ → правила выше.
const BUILTIN_NAMES: Record<string, string> = {
  fuel: 'Топливо', repair: 'Ремонт / запчасти', salary: 'Зарплата', tax: 'Налоги', office: 'Офис', comm: 'Связь', other: 'Прочее',
};
export async function aiParseQuickExpense(text: string, cats: Cat[], wallets: Wallet[], anthropic: any): Promise<Proposal | null | 'note'> {
  const mineW = myWallets(wallets);
  const catList = [...cats.filter((c) => !c.hidden).map((c) => [c.id, c.name]), ...Object.entries(BUILTIN_NAMES)];
  const catIds = catList.map(([id]) => id), walletIds = mineW.map((w) => w.id);
  const tool = {
    name: 'record_expense',
    description: 'Результат разбора сообщения директора: расход из его кошелька или просто заметка.',
    input_schema: {
      type: 'object',
      properties: {
        is_expense: { type: 'boolean', description: 'true — сообщение описывает трату денег (что-то оплачено/куплено/выдано); false — заметка, напоминание, вопрос' },
        amount: { type: 'number', description: 'Сумма траты числом (1,2 млн = 1200000; 500к = 500000; 150$ = 150)' },
        currency: { type: 'string', enum: ['UZS', 'USD'] },
        category: { type: 'string', enum: catIds },
        wallet: { type: 'string', enum: walletIds },
      },
      required: ['is_expense'],
    },
  };
  const system = 'Ты разбираешь короткие сообщения директора транспортной компании (Узбекистан) о его тратах из личных кошельков. ' +
    'Сумы — по умолчанию; доллары — если есть $, «дол», «usd», «бакс». Категории (id — название): ' +
    catList.map(([id, n]) => `${id} — ${n}`).join('; ') + '. Кошельки (id — название): ' +
    mineW.map((w) => `${w.id} — ${w.name}${(w.currency || 'UZS') === 'USD' ? ' (доллары)' : ''}`).join('; ') +
    '. Кошелёк: доллары — долларовый; «карта/пластик» — карта; иначе наличные сум. Если не подходит ни одна категория — "own" (если есть) или "other". ' +
    'Всегда отвечай вызовом инструмента record_expense.';
  const resp: any = await anthropic.messages.create({
    model: 'claude-haiku-5-5', max_tokens: 1024, system, tools: [tool],
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: text }],
  }, { timeout: 15000, maxRetries: 1 });
  const use = (resp.content || []).find((b: any) => b.type === 'tool_use' && b.name === 'record_expense');
  if (!use) return null;
  const r = use.input || {};
  if (r.is_expense === false) return 'note';
  const amount = Number(r.amount);
  if (!(amount > 0)) return null;
  let currency: 'UZS' | 'USD' = r.currency === 'USD' ? 'USD' : 'UZS';
  let wallet = walletIds.includes(r.wallet) ? r.wallet : guessWallet(text, wallets, currency);
  const w = mineW.find((x) => x.id === wallet);
  if (w && ((w.currency || 'UZS') === 'USD') !== (currency === 'USD')) wallet = guessWallet(text, wallets, currency);  // валюта и кошелёк должны совпадать
  if (!wallet) return null;
  const cat = catIds.includes(r.category) ? r.category : guessCat(text, cats);
  return { amount: currency === 'USD' ? Math.round(amount * 100) / 100 : Math.round(amount), currency, wallet, cat };
}

export function parseQuickExpense(text: string, cats: Cat[], wallets: Wallet[]): Proposal | null {
  const a = parseAmount(text);
  if (!a) return null;
  const wallet = guessWallet(text, wallets, a.currency);
  if (!wallet) return null;
  return { amount: a.amount, currency: a.currency, wallet, cat: guessCat(text, cats) };
}
