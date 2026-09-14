#!/usr/bin/env node
// Сбор данных снимка по официальным API — без браузера и без зависимостей.
//   node scenarios/collect.mjs SVX HGH 2026-09-21
//   node scenarios/collect.mjs --fx CNY
//
// Зачем: цены билетов и лента цен по соседним датам отдаются Travelpayouts (кэш Aviasales),
// курс — ЦБ. Это закрывает большую часть снимка законно и быстро. Остаются только те части,
// у которых официального источника нет: жильё, поезда и местный транспорт — их собирает
// человек, и скрипт честно говорит, чего не хватает, вместо того чтобы делать вид, что собрал всё.
//
// Ошибка возвращается как данные (правило проекта): сеть упала — печатаем причину и что делать.
const TP = "https://api.travelpayouts.com/aviasales/v3/prices_for_dates";
const CBR = "https://www.cbr.ru/scripts/XML_daily.asp";
const FX_MARKUP = 1.03; // курс ЦБ плюс 3% за конвертацию — правило С6

async function getJson(url, what) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
    if (!res.ok) return { problem: `${what}: источник ответил ${res.status}`, say: "Попробуй позже или проверь токен" };
    return await res.json();
  } catch (e) {
    return { problem: `${what}: ${e.message}`, say: "Проверь сеть и повтори один раз" };
  }
}

// Цены по датам: одним запросом получаем и сами предложения, и ленту цен для правила С7.
export async function collectFlights({ origin, destination, month, token }) {
  const url = `${TP}?origin=${origin}&destination=${destination}&departure_at=${month}`
    + `&currency=rub&limit=30&sorting=price&token=${token}`;
  const j = await getJson(url, `билеты ${origin} → ${destination}`);
  if (j.problem) return j;
  if (!j.success) {
    return { problem: `билеты ${origin} → ${destination}: ${JSON.stringify(j).slice(0, 120)}`, say: "Проверь токен Travelpayouts" };
  }

  const flights = (j.data ?? []).map((f) => ({
    date: f.departure_at?.slice(0, 10),
    priceRub: f.price,
    transfers: f.transfers,
    flight: `${f.airline} ${f.flight_number}`,
    durationMin: f.duration,
    link: f.link ? `https://www.aviasales.ru${f.link}` : null,
  }));

  // Лента цен — минимальная цена на каждую дату. Это и есть priceLadder формата снимка.
  const byDate = new Map();
  for (const f of flights) {
    if (!f.date) continue;
    const prev = byDate.get(f.date);
    if (prev === undefined || f.priceRub < prev) byDate.set(f.date, f.priceRub);
  }
  const ladder = [...byDate.entries()].sort().map(([date, amount]) => ({ date, amount, currency: "RUB" }));

  return { flights, ladder, checkedAt: new Date().toISOString() };
}

export async function collectFx(currency) {
  let xml;
  try {
    const res = await fetch(CBR, { signal: AbortSignal.timeout(25_000) });
    if (!res.ok) return { problem: `курс ${currency}: ЦБ ответил ${res.status}`, say: "Повтори позже" };
    xml = new TextDecoder("windows-1251").decode(await res.arrayBuffer());
  } catch (e) {
    return { problem: `курс ${currency}: ${e.message}`, say: "Проверь сеть и повтори один раз" };
  }
  const date = xml.match(/Date="([\d.]+)"/)?.[1];
  const block = xml.match(new RegExp(`<CharCode>${currency}</CharCode>[\\s\\S]*?<Nominal>(\\d+)</Nominal>[\\s\\S]*?<Value>([\\d,]+)</Value>`));
  if (!block) return { problem: `курс ${currency}: в ответе ЦБ такой валюты нет`, say: "Проверь код валюты" };
  const cbr = Number(block[2].replace(",", ".")) / Number(block[1]);
  const [d, m, y] = (date ?? "").split(".");
  return {
    currency,
    cbrRate: Number(cbr.toFixed(4)),
    rateToRub: Number((cbr * FX_MARKUP).toFixed(4)),
    source: CBR,
    date: y && m && d ? `${y}-${m}-${d}` : null,
    note: `курс ЦБ ${cbr.toFixed(4)} ₽ плюс 3% за конвертацию`,
  };
}

// Чего официальные источники не дают — говорим прямо, чтобы это не потерялось.
const MANUAL = [
  "жильё — официального источника нет, нужен ключ ETG или ручной сбор",
  "поезда — у РЖД и 12306 публичного API нет",
  "местный транспорт — считается по публичному тарифу и OSRM, инструментом route_cost",
];

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--fx") {
    console.log(JSON.stringify(await collectFx(args[1] ?? "CNY"), null, 2));
    return;
  }
  const [origin, destination, depart] = args;
  if (!origin || !destination || !depart) {
    console.log("Использование: node scenarios/collect.mjs SVX HGH 2026-09-21");
    console.log("               node scenarios/collect.mjs --fx CNY");
    process.exit(1);
  }
  const token = process.env.TRAVELPAYOUTS_TOKEN;
  if (!token) {
    console.error("Нет TRAVELPAYOUTS_TOKEN в окружении: экспортируй .env перед запуском");
    process.exit(1);
  }

  const month = depart.slice(0, 7);
  const r = await collectFlights({ origin, destination, month, token });
  if (r.problem) {
    console.error(r.problem, "—", r.say);
    process.exit(1);
  }

  console.log(`${origin} → ${destination}, ${month}: предложений ${r.flights.length}, дат в ленте ${r.ladder.length}`);
  console.log("\nдешёвые варианты:");
  for (const f of r.flights.slice(0, 5)) {
    console.log(`  ${f.date} | ${f.priceRub} ₽ | пересадок ${f.transfers} | ${f.flight}`);
  }
  const onDate = r.ladder.find((l) => l.date === depart);
  console.log(`\nна заявленную дату ${depart}: ${onDate ? onDate.amount + " ₽" : "рейсов нет"}`);
  console.log("лента цен:", r.ladder.map((l) => `${l.date.slice(5)} ${l.amount}`).join("  "));
  console.log("\nсобирается человеком:");
  for (const m of MANUAL) console.log("  •", m);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
