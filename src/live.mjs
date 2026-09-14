// Живые источники — предложения под произвольный запрос, которых нет в снимке эталонов
// (решение автора 2026-09-14: агент ищет варианты, а не летает по 10 шаблонам).
// Билеты — кэш поисков Aviasales через Travelpayouts Data API. Ошибки — данными: { problem, say }.
import { DAY_MS } from "./sources.mjs";

const TIMEOUT_MS = 25_000;
const PRICES_URL = "https://api.travelpayouts.com/aviasales/v3/prices_for_dates";
const PLACES_URL = "https://autocomplete.travelpayouts.com/places2";
const CITIES_URL = "https://api.travelpayouts.com/data/ru/cities.json";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 7;

async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { problem: `HTTP ${res.status}` };
    return { json: await res.json() };
  } catch (e) {
    return { problem: e.message };
  }
}

// Город по-русски → код Travelpayouts и страна (проверено 2026-09-14: «Ташкент» → TAS, UZ).
async function findCity(name) {
  const r = await getJson(`${PLACES_URL}?term=${encodeURIComponent(name)}&locale=ru&types[]=city`);
  if (r.problem) return { problem: `автоподсказка городов: ${r.problem}` };
  const c = Array.isArray(r.json) ? r.json[0] : null;
  if (!c?.code) return { problem: `город «${name}» не найден`, notFound: true };
  return { code: c.code, name: c.name ?? name, countryCode: c.country_code ?? null, coordinates: c.coordinates ?? null };
}

// Сбой сети — не «города нет»: иначе агент скажет пользователю, что Ташкента не существует.
const citySay = (r, name) => (r.notFound ? `Не нашёл город «${name}».` : "Справочник городов сейчас не ответил — повтори чуть позже.");

// Справочник городов (~3,5 МБ) грузим один раз на процесс: в ответе с ценами у назначения
// есть только код, а для визарана нужно знать страну.
let citiesCache = null;
async function cityDirectory() {
  if (citiesCache) return citiesCache;
  const r = await getJson(CITIES_URL);
  if (r.problem || !Array.isArray(r.json)) return { problem: `справочник городов: ${r.problem ?? "ответ не список"}` };
  citiesCache = new Map(r.json.map((c) => [c.code, { name: c.name ?? c.code, countryCode: c.country_code ?? null }]));
  return citiesCache;
}

// В ссылке варианта: t=[перевозчик][вылет 10 цифр][прилёт 10][длительность 6][аэропорты] — время местное,
// записанное как эпоха UTC; static_fare_key: H1 — ручная кладь, L1_<мест>_<кг> — багаж (сверено
// с тарифами Победы 2026-09-14); search_date=ДДММГГГГ — когда кэш обновлялся для этой цены.
function parseLink(link) {
  let params;
  try {
    params = new URL(link, "https://www.aviasales.ru").searchParams;
  } catch {
    return {};
  }
  const leg = (params.get("t") ?? "").match(/^(?:[A-Z0-9]{2}(?=\d{26}[A-Z]))?(\d{10})(\d{10})(\d{6})([A-Z]+)/);
  const key = params.get("static_fare_key") ?? "";
  const bag = key.match(/\|L1_(\d+)_(\d+)\|/);
  const day = (params.get("search_date") ?? "").match(/^(\d{2})(\d{2})(\d{4})$/);
  return {
    arriveLocal: leg ? new Date(Number(leg[2]) * 1000).toISOString().slice(0, 16) : null,
    baggage: bag ? `ручная кладь и багаж ${bag[1]} место до ${bag[2]} кг` : /\|H1\|/.test(key) ? "только ручная кладь" : "без ручной клади и багажа",
    cacheDate: day ? `${day[3]}-${day[2]}-${day[1]}` : null,
  };
}

const offsetText = (min) =>
  `${min < 0 ? "-" : "+"}${String(Math.floor(Math.abs(min) / 60)).padStart(2, "0")}:${String(Math.abs(min) % 60).padStart(2, "0")}`;
const hm = (iso) => iso.slice(11, 16);

function toOffer(f, component, origin, cities) {
  if (typeof f?.departure_at !== "string" || typeof f.price !== "number" || typeof f.link !== "string") return null;
  const { arriveLocal, baggage, cacheDate } = parseLink(f.link);
  const minutes = Number(f.duration_to ?? f.duration);
  // Пояса прилёта нет в ответе: вычисляем из вылета (с поясом), длительности и местного времени прилёта из ссылки.
  let arriveAt = null;
  if (arriveLocal && Number.isFinite(minutes)) {
    const arriveUtc = Date.parse(f.departure_at) + minutes * 60_000;
    const offset = Math.round((Date.parse(`${arriveLocal}Z`) - arriveUtc) / 60_000);
    arriveAt = `${arriveLocal}:00${offsetText(offset)}`;
  }
  const dest = cities.get(f.destination) ?? { name: f.destination, countryCode: null };
  const days = arriveAt ? Math.round((Date.parse(arriveAt.slice(0, 10)) - Date.parse(f.departure_at.slice(0, 10))) / DAY_MS) : 0;
  const duration = Number.isFinite(minutes) ? `, ${Math.floor(minutes / 60)} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""} в пути` : "";
  return {
    id: `live_${component === "transport_back" ? "back" : "out"}_${f.origin}_${f.destination}_${f.airline}${f.flight_number}_${f.departure_at.slice(0, 16).replace(/\D/g, "")}_${f.price}`,
    component,
    title:
      `${f.airline} ${f.flight_number}, ${origin.name} ${hm(f.departure_at)} → ${dest.name}${dest.countryCode ? ` (${dest.countryCode})` : ""} ` +
      `${arriveAt ? hm(arriveAt) + (days > 0 ? ` (+${days})` : "") : "— время прилёта не указано"}, ` +
      `${f.transfers ? `пересадок: ${f.transfers}` : "прямой"}${duration}`,
    route: { from: origin.name, to: dest.name },
    country: dest.countryCode,
    departAt: f.departure_at,
    arriveAt,
    price: { amount: f.price, currency: "RUB" },
    priceCovers: { travelers: 1, date: f.departure_at.slice(0, 10), baggage },
    note:
      `Цена из кэша поисков Aviasales (Travelpayouts), кэш обновлён ${cacheDate ?? "— дата не указана"}; ` +
      `перед покупкой проверь по ссылке${f.gate ? `. Продавец в кэше: ${f.gate}` : ""}`,
    sourceUrl: `https://www.aviasales.ru${f.link}`,
    // Решение автора 2026-09-14: показываем, когда обновлялся кэш, а не время нашего запроса.
    checkedAt: cacheDate,
    foundVia: "aggregator",
    live: true,
  };
}

/**
 * Живой поиск билетов в одну сторону. from — город вылета по-русски; to — город назначения
 * или ничего (тогда самые дешёвые направления); date..dateTo — дни вылета, не больше недели;
 * abroadOnly — только в другую страну; directOnly — только прямые.
 * Успех: { offers, origin, destination, days }. Неудача: { problem, say }.
 */
export async function liveFlights({ from, to, date, dateTo, component = "transport_out", abroadOnly = false, directOnly = false } = {}) {
  const token = process.env.TRAVELPAYOUTS_TOKEN;
  if (!token) return { problem: "нет TRAVELPAYOUTS_TOKEN в переменных окружения", say: "Живой поиск билетов сейчас недоступен." };
  if (typeof from !== "string" || !from.trim()) return { problem: "from — нужен город вылета", say: "Не понял, откуда лететь." };
  const last = dateTo ?? date;
  if (!ISO_DAY.test(date ?? "") || !ISO_DAY.test(last) || last < date) {
    return { problem: "date/dateTo — нужны даты YYYY-MM-DD, dateTo не раньше date", say: "Не понял даты вылета." };
  }
  const days = [];
  for (let t = Date.parse(date); t <= Date.parse(last) && days.length < MAX_DAYS; t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }

  const [origin, destination, cities] = await Promise.all([findCity(from), to ? findCity(to) : null, cityDirectory()]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, from) };
  if (destination?.problem) return { problem: destination.problem, say: citySay(destination, to) };
  if (cities.problem && abroadOnly) return { problem: cities.problem, say: "Не удалось узнать страны направлений — повтори позже." };
  const directory = cities.problem ? new Map() : cities;

  const answers = await Promise.all(
    days.map((d) =>
      getJson(
        `${PRICES_URL}?origin=${origin.code}${destination ? `&destination=${destination.code}` : ""}&departure_at=${d}` +
          `&one_way=true&direct=${directOnly === true}&sorting=price&limit=30&currency=rub&token=${token}`,
      ),
    ),
  );
  const ok = answers.filter((a) => a.json?.success === true);
  if (ok.length === 0) {
    return { problem: `билеты: ${answers[0]?.problem ?? "источник ответил без success"}`, say: "Живой источник билетов не ответил." };
  }

  const byId = new Map();
  for (const f of ok.flatMap((a) => a.json.data ?? [])) {
    const offer = toOffer(f, component, origin, directory);
    if (!offer) continue;
    if (abroadOnly && (!offer.country || offer.country === origin.countryCode)) continue;
    byId.set(offer.id, offer);
  }
  const offers = [...byId.values()].sort((a, b) => a.price.amount - b.price.amount);
  return { offers, origin, destination, days };
}

// ---- Яндекс Расписания: поезда, автобусы и рейсы между городами, в том числе между странами ----
// Проверено 2026-09-14: Ташкент → Шымкент отдаёт поезд 001Ь «Ташкент — Алматы» и рейсы; цен у поездов нет.
// На ошибках API кладёт в ответ адрес запроса вместе с ключом — тело ошибки наружу не отдаём, только HTTP-статус.
const RASP_URL = "https://api.rasp.yandex.net/v3.0";
const TRANSPORT_NAMES = { train: "поезд", suburban: "электричка", bus: "автобус", plane: "рейс", water: "теплоход", helicopter: "вертолёт" };

// Цены поездов: у API Расписаний их нет, а страница поиска rasp.yandex.ru/search/train/ их показывает
// (решение автора 2026-09-14 — снимать через Playwright; robots.txt поиск не закрывает). Тарифы приходят
// двумя путями: из кэша — в window.INITIAL_STATE, иначе — ответами /api/batch. Форма у ответов разная,
// поэтому обходим JSON целиком и берём любые объекты-сегменты с номером, отправлением и tariffs.classes.
const CLASS_NAMES = { sitting: "сидячие", platzkarte: "плацкарт", compartment: "купе", suite: "СВ", soft: "люкс", common: "общий" };

export function trainTariffsFrom(json, found = new Map()) {
  const walk = (v, depth) => {
    if (!v || typeof v !== "object" || depth > 20) return;
    const number = v.number ?? v.thread?.number;
    const classes = v.tariffs?.classes;
    if (typeof v.departure === "string" && typeof number === "string" && classes && typeof classes === "object") {
      const list = Object.entries(classes)
        .filter(([, t]) => typeof t?.price?.value === "number")
        .map(([name, t]) => ({ name, amount: t.price.value, currency: t.price.currency ?? "RUB", seats: t.seats ?? null }));
      if (list.length > 0) found.set(`${number}|${Date.parse(v.departure)}`, list);
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(json, 0);
  return found;
}

// Один заход браузера на направление и дату. Успех: { tariffs: Map «номер|отправление» → классы }. Неудача: { problem }.
// ponytail: новый браузер на каждый вызов (~2 с); держать один открытым — если поездов в запросах станет много.
export async function trainTariffsFromPage({ fromCode, toCode, date }) {
  let chromium;
  try {
    ({ chromium } = await import("playwright-core"));
  } catch {
    return { problem: "нет playwright-core — выполни npm install" };
  }
  let browser;
  const found = new Map();
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true });
    const page = await browser.newPage({ locale: "ru-RU" });
    const bodies = [];
    page.on("response", (r) => {
      if (r.url().startsWith("https://rasp.yandex.ru/api/batch")) bodies.push(r.json().then((j) => trainTariffsFrom(j, found)).catch(() => null));
    });
    await page.goto(`https://rasp.yandex.ru/search/train/?fromId=${fromCode}&toId=${toCode}&when=${date}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    trainTariffsFrom(await page.evaluate(() => window.INITIAL_STATE?.search ?? null), found);
    // Цены не из кэша страница догружает сама: ждём, пока они не появятся в тексте (проверено на 28.10 — около 2 с).
    await page
      .waitForFunction(() => !window.INITIAL_STATE?.search?.queryingPrices || /от\s[\d\s ]+₽/.test(document.body.innerText), null, { timeout: 15_000 })
      .catch(() => null);
    await Promise.all(bodies);
    return { tariffs: found };
  } catch (e) {
    return { problem: `страница цен поездов: ${String(e.message).split("\n")[0]}` };
  } finally {
    await browser?.close();
  }
}

// Код города в Расписаниях — по координатам из автоподсказки Travelpayouts.
async function raspCity(city, key) {
  const { lat, lon } = city.coordinates ?? {};
  if (typeof lat !== "number" || typeof lon !== "number") return { problem: `у города «${city.name}» нет координат` };
  const r = await getJson(`${RASP_URL}/nearest_settlement/?apikey=${key}&lat=${lat}&lng=${lon}&distance=30&lang=ru_RU&format=json`);
  if (r.problem || !r.json?.code) return { problem: `Расписания не нашли город «${city.name}»${r.problem ? `: ${r.problem}` : ""}` };
  return { code: r.json.code };
}

/**
 * Живое расписание между городами: прямые варианты на дату. transport — any | train | bus | suburban | plane.
 * Цен у поездов и автобусов источник обычно не даёт — у таких предложений price: null.
 * Успех: { offers, origin, destination }. Неудача: { problem, say }.
 */
export async function liveSchedule(
  { from, to, date, component = "transport_out", transport = "any" } = {},
  { trainTariffs = trainTariffsFromPage } = {},
) {
  const key = process.env.YANDEX_RASP_API_KEY;
  if (!key) return { problem: "нет YANDEX_RASP_API_KEY в переменных окружения", say: "Живое расписание сейчас недоступно." };
  if (typeof from !== "string" || !from.trim() || typeof to !== "string" || !to.trim()) {
    return { problem: "from/to — нужны города отправления и назначения", say: "Не понял, откуда и куда ехать." };
  }
  if (!ISO_DAY.test(date ?? "")) return { problem: "date — нужна дата YYYY-MM-DD", say: "Не понял дату поездки." };

  const [origin, destination] = await Promise.all([findCity(from), findCity(to)]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, from) };
  if (destination.problem) return { problem: destination.problem, say: citySay(destination, to) };
  const [a, b] = await Promise.all([raspCity(origin, key), raspCity(destination, key)]);
  if (a.problem || b.problem) return { problem: a.problem ?? b.problem, say: "Расписания не знают один из городов." };

  const types = transport === "any" ? "" : `&transport_types=${transport}`;
  const r = await getJson(`${RASP_URL}/search/?apikey=${key}&from=${a.code}&to=${b.code}&date=${date}${types}&limit=100&lang=ru_RU&format=json`);
  if (r.problem) return { problem: `расписание: ${r.problem}`, say: "Живое расписание не ответило." };

  const checkedAt = `${new Date().toISOString().slice(0, 19)}Z`;
  const sourceUrl = `https://rasp.yandex.ru/search/?fromId=${a.code}&toId=${b.code}&when=${date}`;
  // Варианты с пересадкой приходят без нитки (thread) — ponytail: берём только прямые, пересадки добавить при нужде.
  const offers = (r.json?.segments ?? [])
    .filter((s) => s?.thread && typeof s.departure === "string" && typeof s.arrival === "string")
    .map((s) => {
      const place = (s.tickets_info?.places ?? []).find((p) => typeof p?.price?.whole === "number");
      const minutes = Math.round((Date.parse(s.arrival) - Date.parse(s.departure)) / 60_000);
      const days = Math.round((Date.parse(s.arrival.slice(0, 10)) - Date.parse(s.departure.slice(0, 10))) / DAY_MS);
      const kind = TRANSPORT_NAMES[s.thread.transport_type] ?? s.thread.transport_type;
      return {
        id: `live_rasp_${component === "transport_back" ? "back" : "out"}_${s.thread.uid}_${s.departure.slice(0, 16).replace(/\D/g, "")}`,
        component,
        title:
          `${kind} ${s.thread.number} «${s.thread.title}», ${s.from?.title} ${hm(s.departure)} → ${s.to?.title} ${hm(s.arrival)}` +
          `${days > 0 ? ` (+${days})` : ""}, ${Math.floor(minutes / 60)} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""} в пути`,
        route: { from: origin.name, to: destination.name },
        country: destination.countryCode,
        transport: s.thread.transport_type,
        number: s.thread.number,
        departAt: s.departure,
        arriveAt: s.arrival,
        price: place ? { amount: place.price.whole + (place.price.cents ?? 0) / 100, currency: place.currency ?? "RUB" } : null,
        priceCovers: { travelers: 1, date: s.departure.slice(0, 10) },
        note: place ? "Цена из Яндекс Расписаний" : "Расписание из Яндекс Расписаний; цену источник не даёт — проверь у перевозчика",
        sourceUrl,
        checkedAt,
        foundVia: "other",
        live: true,
      };
    });
  // Цены поездов — со страницы поиска Расписаний, одним заходом браузера на все поезда направления.
  const trains = offers.filter((o) => o.transport === "train" && !o.price);
  if (trains.length > 0) {
    const pageUrl = `https://rasp.yandex.ru/search/train/?fromId=${a.code}&toId=${b.code}&when=${date}`;
    const got = await trainTariffs({ fromCode: a.code, toCode: b.code, date });
    for (const o of trains) {
      o.sourceUrl = pageUrl;
      const classes = got.tariffs?.get(`${o.number}|${Date.parse(o.departAt)}`);
      if (!classes) {
        if (got.problem) o.note = `Расписание из Яндекс Расписаний; цену со страницы снять не удалось (${got.problem}) — проверь по ссылке`;
        continue;
      }
      const cheapest = classes.reduce((m, c) => (c.amount < m.amount ? c : m));
      o.price = { amount: cheapest.amount, currency: cheapest.currency };
      o.priceClasses = classes
        .map((c) => `${CLASS_NAMES[c.name] ?? c.name} от ${Math.round(c.amount)} ${c.currency === "RUB" ? "₽" : c.currency}${c.seats != null ? ` (мест: ${c.seats})` : ""}`)
        .join(", ");
      o.note = `Цена со страницы Яндекс Расписаний — примерная, с комиссией Яндекса. Классы: ${o.priceClasses}`;
    }
  }
  return { offers, origin, destination };
}
