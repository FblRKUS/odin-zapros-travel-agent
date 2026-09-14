#!/usr/bin/env node
// Обращения к внешним источникам, которых нет в снимке: маршруты такси (OSRM),
// табло вылета аэропорта (Яндекс Расписания) и лента цен по соседним датам из снимка.
// Общее правило проекта: источник не дал результат — функция возвращает объект
// с описанием проблемы (problem) и подсказкой пользователю (say), а не бросает исключение.
// Модель не должна выдумывать данные, которых нет, — поэтому выдумывать их не должен и код.

export const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Date.parse переносит 2026-02-31 на март, поэтому сверяем разобранную дату с исходной строкой.
// Экспортируется: те же проверки нужны agent.mjs и scenarios/validate.mjs — одна копия на проект.
export function isIsoDate(v) {
  if (!ISO_DATE.test(v ?? "")) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function isCoord(p) {
  return Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n));
}

function isTariff(t) {
  return (
    t != null &&
    ["base", "includedKm", "includedMin", "perKm", "perMin"].every(
      (k) => typeof t[k] === "number" && Number.isFinite(t[k]),
    )
  );
}

// ---- 1) routeCost — стоимость и время поездки на такси по публичному тарифу и маршруту OSRM ----

const OSRM_TIMEOUT_MS = 8000;

/**
 * from, to — координаты [долгота, широта]. tariff — публичный тариф такси:
 * { base, includedKm, includedMin, perKm, perMin }.
 * Успех: { km, minutes, rub, sourceUrl, approximate: true } — пометка «ориентировочно» обязательна (С5).
 * Неудача: { problem, say } — маршрут не построен или сервис не ответил.
 */
export async function routeCost({ from, to, tariff } = {}) {
  if (!isCoord(from) || !isCoord(to)) {
    return {
      problem: "route_cost: from/to — нужны координаты [долгота, широта]",
      say: "Не получилось посчитать доезд: координаты точек заданы неверно.",
    };
  }
  if (!isTariff(tariff)) {
    return {
      problem: "route_cost: tariff — нужны числа base, includedKm, includedMin, perKm, perMin",
      say: "Не получилось посчитать доезд: не задан тариф такси.",
    };
  }

  const url = `https://router.project-osrm.org/route/v1/driving/${from[0]},${from[1]};${to[0]},${to[1]}?overview=false`;

  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(OSRM_TIMEOUT_MS) });
  } catch (e) {
    return {
      problem: `route_cost: OSRM не ответил — ${e.message}`,
      say: "Не получилось посчитать стоимость доезда: маршрутный сервис недоступен сейчас.",
    };
  }
  if (!res.ok) {
    return {
      problem: `route_cost: OSRM вернул HTTP ${res.status}`,
      say: "Не получилось посчитать стоимость доезда: маршрутный сервис ответил ошибкой.",
    };
  }

  let body;
  try {
    body = await res.json();
  } catch (e) {
    return {
      problem: `route_cost: OSRM вернул не JSON — ${e.message}`,
      say: "Не получилось посчитать стоимость доезда: неожиданный ответ маршрутного сервиса.",
    };
  }

  const route = body?.routes?.[0];
  if (body?.code !== "Ok" || !route) {
    return {
      problem: `route_cost: OSRM не построил маршрут (code: ${body?.code ?? "нет ответа"})`,
      say: "Не получилось построить маршрут между этими точками.",
    };
  }

  // Расстояние и время НЕокруглённые — округление здесь даёт расхождение с ценами,
  // уже записанными в снимке (проверено на такси Екатеринбурга, см. reference-v1.json).
  const km = route.distance / 1000;
  const minutes = route.duration / 60;
  // Включённые в base км/минуты не «возвращаются» деньгами: короче включённого — платишь base.
  const rub =
    tariff.base +
    tariff.perKm * Math.max(0, km - tariff.includedKm) +
    tariff.perMin * Math.max(0, minutes - tariff.includedMin);

  return { km, minutes, rub, sourceUrl: url, approximate: true };
}

// ---- 2) departureBoard — табло вылета аэропорта (Яндекс Расписания) ----

const RASP_TIMEOUT_MS = 8000;
// Условия Яндекс Расписаний (п. 3.2.4) запрещают сохранять эти данные — разрешено только
// временное кэширование. Поэтому результат не пишется в снимок, а живёт в памяти процесса
// считаные минуты: этого хватает, чтобы не долбить API повторными вызовами в рамках одного
// хода агента, и достаточно недолго, чтобы не превратиться в постоянное хранилище.
const RASP_CACHE_TTL_MS = 5 * 60 * 1000;
const raspCache = new Map(); // ключ "IATA_дата" → { expiresAt, data }

function pruneRaspCache(now) {
  for (const [key, entry] of raspCache) {
    if (entry.expiresAt <= now) raspCache.delete(key);
  }
}

/**
 * iata — код аэропорта вылета, date — дата ISO (YYYY-MM-DD).
 * Успех: { iata, date, directions: [{ direction, flights, carriers }], source, sourceUrl, checkedAt }.
 * Неудача (нет ключа, сеть, таймаут, ошибка сервиса): { problem, say }.
 */
export async function departureBoard({ iata, date } = {}) {
  if (typeof iata !== "string" || iata.trim() === "") {
    return {
      problem: "departure_board: iata — нужен код аэропорта вылета",
      say: "Не могу посмотреть табло вылета: не указан аэропорт.",
    };
  }
  iata = iata.trim(); // иначе пробелы по краям уходят в URL и в ключ кэша нетронутыми
  if (!isIsoDate(date)) {
    return {
      problem: "departure_board: date — нужна дата ISO (YYYY-MM-DD)",
      say: "Не могу посмотреть табло вылета: не указана дата.",
    };
  }

  const apiKey = process.env.YANDEX_RASP_API_KEY;
  if (!apiKey) {
    return {
      problem: "departure_board: нет YANDEX_RASP_API_KEY в переменных окружения",
      say: "Табло вылета сейчас недоступно: ключ Яндекс Расписаний не настроен. Продолжаю без него.",
    };
  }

  const now = Date.now();
  const cacheKey = `${iata}_${date}`;
  pruneRaspCache(now);
  const cached = raspCache.get(cacheKey);
  if (cached) return cached.data;

  const url =
    `https://api.rasp.yandex.net/v3.0/schedule/?apikey=${encodeURIComponent(apiKey)}` +
    `&station=${encodeURIComponent(iata)}&system=iata&date=${encodeURIComponent(date)}` +
    `&transport_types=plane&event=departure`;

  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(RASP_TIMEOUT_MS) });
  } catch (e) {
    return {
      problem: `departure_board: Яндекс Расписания не ответили — ${e.message}`,
      say: "Табло вылета сейчас недоступно. Продолжаю без него.",
    };
  }
  if (!res.ok) {
    // Яндекс на ошибках параметров/ключа тоже отдаёт JSON с описанием — вытаскиваем, если получится.
    let detail = "";
    try {
      const errBody = await res.json();
      // Только текст: объект ошибки Расписаний содержит адрес запроса вместе с ключом API.
      detail =
        (typeof errBody?.error === "string" ? errBody.error : errBody?.error?.text) ?? errBody?.errors?.[0]?.message ?? "";
    } catch {
      // тело не JSON — оставляем detail пустым, HTTP-статуса достаточно для диагностики
    }
    return {
      problem: `departure_board: Яндекс Расписания вернули HTTP ${res.status}${detail ? " — " + detail : ""}`,
      say: "Табло вылета сейчас недоступно. Продолжаю без него.",
    };
  }

  let body;
  try {
    body = await res.json();
  } catch (e) {
    return {
      problem: `departure_board: Яндекс Расписания вернули не JSON — ${e.message}`,
      say: "Табло вылета сейчас недоступно. Продолжаю без него.",
    };
  }

  const schedule = Array.isArray(body?.schedule) ? body.schedule : [];
  const byDirection = new Map();
  for (const item of schedule) {
    const direction = item?.thread?.title ?? item?.thread?.short_title ?? "направление не указано";
    const carrier = item?.thread?.carrier?.title ?? item?.thread?.carrier?.code ?? "перевозчик не указан";
    const entry = byDirection.get(direction) ?? { direction, flights: 0, carriers: new Set() };
    entry.flights += 1;
    entry.carriers.add(carrier);
    byDirection.set(direction, entry);
  }
  const directions = [...byDirection.values()]
    .map((d) => ({ direction: d.direction, flights: d.flights, carriers: [...d.carriers] }))
    .sort((a, b) => b.flights - a.flights || a.direction.localeCompare(b.direction, "ru"));

  const result = {
    iata,
    date,
    directions,
    // Условия сервиса (п. 2.3.5) требуют ссылку на Яндекс Расписания везде, где показаны эти данные.
    source: "Яндекс Расписания",
    sourceUrl: "https://rasp.yandex.ru",
    checkedAt: new Date(now).toISOString(),
  };
  raspCache.set(cacheKey, { expiresAt: now + RASP_CACHE_TTL_MS, data: result });
  return result;
}

// ---- 3) nearbyDates — цены на соседние даты из priceLadder снимка (правило С7) ----

// Снимок агента хранит ленты по всем сценариям либо уже одним плоским списком (snapshot.priceLadder,
// по аналогии с offers/absences), либо как исходный документ со сценариями — на этот случай собираем
// ленты из каждого сценария. Какой из двух вариантов даст сборщик снимка — открытый вопрос, см. итог.
function extractPriceLadders(snapshot) {
  if (Array.isArray(snapshot?.priceLadder)) return snapshot.priceLadder;
  if (Array.isArray(snapshot?.scenarios)) {
    return snapshot.scenarios.flatMap((s) => (Array.isArray(s?.priceLadder) ? s.priceLadder : []));
  }
  return [];
}

/**
 * component, from, to — как в priceLadder[].component/route. date — заявленная дата (ISO),
 * windowDays — сколько дней в обе стороны считать «соседними» (по умолчанию 2, правило С7).
 * Данных нет — не ошибка: возвращается { dates: [], note }, а не {problem, say}.
 * Есть данные: { dates: [{ date, amount, currency, deltaRub }], note, source, sourceUrl, checkedAt }.
 * deltaRub — на сколько дата дороже (+) или дешевле (−) заявленной; null, если сравнить не с чем
 * (в ленте нет цены на саму заявленную дату, либо цены не в рублях, а курса в ladder.fx нет —
 * loadSnapshot кладёт его туда по каждой валюте ленты).
 */
export function nearbyDates(snapshot, { component, from, to, date, windowDays = 2 } = {}) {
  if (!component || !from || !to || !isIsoDate(date)) {
    return {
      dates: [],
      note: "nearby_dates: нужны component, from, to и дата в формате ISO (YYYY-MM-DD)",
    };
  }

  const ladder = extractPriceLadders(snapshot).find(
    (l) => l?.component === component && l?.route?.from === from && l?.route?.to === to,
  );
  if (!ladder || !Array.isArray(ladder.prices) || ladder.prices.length === 0) {
    return {
      dates: [],
      note: `В снимке нет ленты цен для ${component} ${from} → ${to} — сравнить соседние даты нечем`,
    };
  }

  const anchor = ladder.prices.find((p) => p?.date === date);
  const lower = Date.parse(date) - windowDays * DAY_MS;
  const upper = Date.parse(date) + windowDays * DAY_MS;
  // Цена записи в рублях по курсу из снимка (С6); null — курса нет, в рубли не переводим.
  const toRub = (p) => {
    if (typeof p?.amount !== "number") return null;
    if (p.currency === "RUB") return p.amount;
    const rate = ladder.fx?.[p.currency]?.rateToRub;
    return typeof rate === "number" && rate > 0 ? p.amount * rate : null;
  };
  const anchorRub = anchor ? toRub(anchor) : null;

  const dates = ladder.prices
    .filter((p) => isIsoDate(p?.date) && p.date !== date)
    .filter((p) => {
      const t = Date.parse(p.date);
      return t >= lower && t <= upper;
    })
    .map((p) => {
      const rub = toRub(p);
      return {
        date: p.date,
        amount: p.amount,
        currency: p.currency,
        deltaRub: anchorRub !== null && rub !== null ? Math.round(rub - anchorRub) : null,
      };
    })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  if (dates.length === 0) {
    return {
      dates: [],
      note: `В ленте ${component} ${from} → ${to} нет дат в пределах ±${windowDays} дн. от ${date}`,
    };
  }

  let note = null;
  if (!anchor) {
    note = `В ленте нет цены на саму заявленную дату ${date} — чистый выигрыш посчитать не с чем, показаны только цены соседних дат`;
  } else if (anchorRub === null) {
    note = `Цены в ленте не в рублях (${anchor.currency}), а курса в снимке нет — deltaRub не пересчитан, сравнивайте по amount/currency`;
  }

  return { dates, note, source: ladder.source, sourceUrl: ladder.sourceUrl, checkedAt: ladder.checkedAt };
}

// ---- 4) placesForGoal — места под цель поездки (OpenStreetMap, Overpass API) ----

// Публичный Overpass лимитирует по частоте: один и тот же запрос отвечает то 200, то 429/504
// (проверено живьём 2026-09-14 — три запроса подряд, третий срезался). Поэтому хостов два:
// при отказе первого пробуем зеркало, и только потом признаём, что данных нет.
const OVERPASS_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const OVERPASS_URL = OVERPASS_URLS[0];
const OVERPASS_TIMEOUT_MS = 25_000;
// Overpass не требует ключа и разрешает автоматический доступ — в отличие от страниц
// агрегаторов, сюда можно ходить прямо из продукта. Теги подобраны и проверены живьём
// 2026-09-14: пляжи Сочи, скальные сектора «Красноярских Столбов», музеи Казани.
const GOAL_SELECTORS = {
  beach: ['nwr["natural"="beach"]', 'nwr["leisure"="beach_resort"]'],
  climbing: ['nwr["sport"="climbing"]'],
  history: ['nwr["tourism"="museum"]', 'nwr["historic"~"^(castle|monument|memorial|ruins|fort)$"]'],
};
export const PLACE_GOALS = Object.keys(GOAL_SELECTORS);
// Область размером с регион Overpass не тянет и отвечает 504 — на город радиуса хватает.
const MAX_RADIUS_M = 30_000;
const MIN_RADIUS_M = 100;
// Заголовок обязателен, и только латиницей: кириллица в User-Agent роняет fetch ещё до сети.
const OVERPASS_HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  "User-Agent": "odin-zapros/0.1 (travel planning agent)",
};

// Расстояние по прямой, метры. Пешеходный маршрут точнее, но ради подписи «в 400 м от жилья»
// гонять OSRM по каждому объекту — расход без пользы.
function straightDistanceM([lon1, lat1], [lon2, lat2]) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * center — [долгота, широта] точки, вокруг которой ищем (обычно жильё из снимка).
 * goal — одна из PLACE_GOALS, radiusM — радиус поиска в метрах (100…30 000).
 * Успех: { goal, center, radiusM, places: [{ name, kind, distanceM, sourceUrl }], source, sourceUrl, checkedAt, note }.
 * Пусто — не ошибка: { places: [], note } — в OSM рядом просто нет подписанных объектов.
 * Неудача (битый вход, сеть, таймаут, не JSON): { problem, say }.
 */
export async function placesForGoal({ center, goal, radiusM = 5000, limit = 10 } = {}) {
  if (!isCoord(center)) {
    return {
      problem: "find_places: center — нужны координаты [долгота, широта]",
      say: "Не получилось подобрать места под цель поездки: не задана точка поиска.",
    };
  }
  if (!GOAL_SELECTORS[goal]) {
    return {
      problem: `find_places: goal — одна из: ${PLACE_GOALS.join(", ")}`,
      say: "Не получилось подобрать места: для этой цели поездки источник мест пока не настроен.",
    };
  }
  if (!(Number.isFinite(radiusM) && radiusM >= MIN_RADIUS_M && radiusM <= MAX_RADIUS_M)) {
    return {
      problem: `find_places: radiusM — число от ${MIN_RADIUS_M} до ${MAX_RADIUS_M} метров`,
      say: "Не получилось подобрать места: радиус поиска задан неверно.",
    };
  }

  const [lon, lat] = center;
  const around = `(around:${Math.round(radiusM)},${lat},${lon})`;
  const body = GOAL_SELECTORS[goal].map((selector) => `${selector}${around};`).join("");
  const query = `[out:json][timeout:25];(${body});out center 60;`;

  let data;
  let lastProblem = null;
  for (const url of OVERPASS_URLS) {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: OVERPASS_HEADERS,
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS),
      });
    } catch (e) {
      lastProblem = `find_places: ${url} не ответил — ${e.message}`;
      continue;
    }
    if (!res.ok) {
      lastProblem = `find_places: ${url} вернул HTTP ${res.status}`;
      continue;
    }
    try {
      data = await res.json();
      lastProblem = null;
      break;
    } catch (e) {
      lastProblem = `find_places: ${url} вернул не JSON — ${e.message}`;
    }
  }
  if (lastProblem !== null) {
    return {
      problem: lastProblem,
      say: "Не получилось подобрать места под цель поездки: карта сейчас недоступна или отвечает ошибкой.",
    };
  }

  const checkedAt = new Date().toISOString();
  const elements = Array.isArray(data?.elements) ? data.elements : [];
  const places = elements
    // Без названия объект в плане по дням бесполезен: пользователю нечего открыть и некуда идти.
    .filter((e) => typeof e?.tags?.name === "string" && e.tags.name.trim() !== "")
    .map((e) => {
      const plat = e.lat ?? e.center?.lat;
      const plon = e.lon ?? e.center?.lon;
      const known = typeof plat === "number" && typeof plon === "number";
      return {
        name: e.tags.name,
        kind: e.tags.natural ?? e.tags.sport ?? e.tags.tourism ?? e.tags.historic ?? e.tags.leisure ?? goal,
        distanceM: known ? Math.round(straightDistanceM(center, [plon, plat])) : null,
        sourceUrl: `https://www.openstreetmap.org/${e.type}/${e.id}`,
      };
    })
    .sort((a, b) => (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity))
    .slice(0, Math.max(1, Math.min(limit, 30)));

  return {
    goal,
    center,
    radiusM,
    places,
    source: "OpenStreetMap (Overpass API)",
    sourceUrl: OVERPASS_URL,
    checkedAt,
    note:
      places.length === 0
        ? `В OpenStreetMap в радиусе ${Math.round(radiusM)} м нет подписанных мест под цель «${goal}» — расширь радиус или скажи пользователю, что данных нет`
        : null,
  };
}
