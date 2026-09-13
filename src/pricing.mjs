// Расчёт стоимости пакета из выбранных предложений снимка.
// Здесь считает код, а не модель: суммы и пересчёт валют — не модельная работа
// (docs/architecture.md → «Разделение обязанностей жёсткое»).
//
// Правила, которым подчиняется расчёт (docs/search-rules.md):
//   С1 — в сумму входят дорога, жильё и местный транспорт; платные места плана
//        по дням (component "day_plan") в сумму не входят и идут в reference справочно.
//   С6 — цена не в рублях пересчитывается по курсу, который уже лежит в снимке
//        (ЦБ + 3% заложены при сборе); нет курса — проблема, а не расчёт по курсу 1.
//   Билет туда-обратно — одна покупка: у обратного сегмента цена 0 и bundledWith
//        на пару; взять только половину такой пары нельзя.
//
// Ошибка источника — данные, а не исключение: pricePackage ничего не бросает
// и не печатает, а складывает проблему в problems с понятным поводом.

export const PRICED_COMPONENTS = new Set(["transport_out", "transport_back", "lodging", "local_transport"]);
const DAY_PLAN = "day_plan";
const KNOWN_COMPONENTS = new Set([...PRICED_COMPONENTS, DAY_PLAN]);
const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Складывает выбранные предложения снимка в пакет.
 * @param {{ offers?: unknown, fx?: unknown }} snapshot — снимок (или сценарий с теми же полями):
 *   offers — плоский список предложений, fx — курсы не-рублёвых валют (см. docs/snapshot-format.md).
 * @param {unknown} offerIds — идентификаторы выбранных предложений.
 * @returns {{ totalRub: number, breakdown: Array<object>, reference: Array<object>, problems: string[] }}
 */
export function pricePackage(snapshot, offerIds) {
  const problems = [];
  const offers = Array.isArray(snapshot?.offers) ? snapshot.offers : null;
  if (!offers) {
    problems.push("snapshot.offers — нужен список предложений, посчитать пакет не из чего");
    return { totalRub: 0, breakdown: [], reference: [], problems };
  }
  if (!Array.isArray(offerIds) || offerIds.length === 0) {
    problems.push("offerIds — нужен непустой список идентификаторов предложений");
    return { totalRub: 0, breakdown: [], reference: [], problems };
  }

  const byId = new Map();
  for (const o of offers) if (typeof o?.id === "string") byId.set(o.id, o);
  const rates = buildRateMap(snapshot?.fx, problems);

  // Повтор в запросе не должен задвоить сумму, но промолчать об этом нельзя.
  const seen = new Set();
  const resolved = []; // { id, offer } — то, что реально нашлось в снимке
  for (const id of offerIds) {
    if (seen.has(id)) {
      problems.push(`${id} — указано в пакете дважды, считаю один раз`);
      continue;
    }
    seen.add(id);
    const offer = byId.get(id);
    if (!offer) {
      problems.push(`${id} — такого предложения нет в снимке`);
      continue;
    }
    resolved.push({ id, offer });
  }
  const takenIds = new Set(resolved.map((r) => r.id));

  checkBundledPairs(resolved, takenIds, byId, problems);

  const breakdown = [];
  const reference = [];
  let totalRub = 0;

  for (const { id, offer } of resolved) {
    const component = offer.component;
    if (!KNOWN_COMPONENTS.has(component)) {
      problems.push(`${id} — неизвестный component «${component}», в пакет не включено`);
      continue;
    }
    const isDayPlan = component === DAY_PLAN;
    if (isDayPlan && offer.price === undefined) continue; // бесплатный пункт плана — считать и показывать нечего

    const rub = priceInRub(offer, rates, id, problems);
    if (rub === null) continue; // проблема уже записана — не включаем ни в сумму, ни в разбивку

    const entry = { offerId: id, component, title: offer.title ?? null, rub: Math.round(rub) };
    if (typeof offer.price?.currency === "string" && offer.price.currency !== "RUB") {
      entry.amount = offer.price.amount;
      entry.currency = offer.price.currency;
    }

    if (isDayPlan) {
      reference.push(entry);
    } else {
      breakdown.push(entry);
      // Складываем НЕокруглённое и округляем один раз в конце — ровно так считает
      // scenarios/validate.mjs. Арифметика обязана совпадать: пакет агента сверяется
      // с эталоном тем же валидатором, а два разных способа счёта сделали бы сверку
      // недействительной. Строки в разбивке округлены отдельно, для показа.
      totalRub += rub;
    }
  }

  return { totalRub: Math.round(totalRub), breakdown, reference, problems };
}

// Курс для каждой не-RUB валюты берём готовым из снимка (С6) — сами по ЦБ не считаем.
function buildRateMap(fx, problems) {
  const rates = new Map();
  if (fx === undefined) return rates;
  if (!Array.isArray(fx)) {
    problems.push("snapshot.fx — нужен список курсов, курсы не учтены");
    return rates;
  }
  for (const f of fx) {
    if (typeof f?.currency === "string" && typeof f?.rateToRub === "number" && f.rateToRub > 0) {
      rates.set(f.currency, f.rateToRub);
    }
  }
  return rates;
}

// Билет туда-обратно — одна покупка: обратный сегмент ссылается на прямой через
// bundledWith с ценой 0. Половина пары в любую сторону — пакет, который нельзя купить.
function checkBundledPairs(resolved, takenIds, byId, problems) {
  for (const { id, offer } of resolved) {
    if (offer.bundledWith === undefined) continue;
    if (!byId.has(offer.bundledWith)) {
      problems.push(`${id} — bundledWith ссылается на ${offer.bundledWith}, которого нет в снимке`);
    } else if (!takenIds.has(offer.bundledWith)) {
      problems.push(`${id} продаётся только вместе с ${offer.bundledWith} — в пакете взята половина билета, так купить нельзя`);
    }
  }
  // Обратная сторона: в снимке пара может ссылаться на взятое предложение,
  // а само оно в пакет не попало — та же ошибка, только с другого конца.
  for (const o of byId.values()) {
    if (o.bundledWith !== undefined && takenIds.has(o.bundledWith) && !takenIds.has(o.id)) {
      problems.push(`${o.bundledWith} продаётся только вместе с ${o.id} — в пакете взята половина билета, так купить нельзя`);
    }
  }
}

// Цена предложения в рублях, null — если посчитать нельзя (проблема уже записана).
function priceInRub(offer, rates, id, problems) {
  if (offer.component === "local_transport" && offer.notNeededReason) {
    if (offer.price?.amount !== 0) {
      problems.push(`${id} — при notNeededReason цена должна быть явным нулём, а указано ${offer.price?.amount}`);
    }
    return 0;
  }

  const { amount, currency } = offer.price ?? {};
  if (!(typeof amount === "number" && amount >= 0)) {
    problems.push(`${id} — нет корректной цены (price.amount), в сумму не включено`);
    return null;
  }
  if (amount === 0) return 0; // бесплатно в любой валюте — конвертировать нечего (например, обратный сегмент билета)
  if (currency === "RUB") return amount;
  if (!CURRENCY_CODE.test(currency ?? "")) {
    problems.push(`${id} — не указана валюта цены, в сумму не включено`);
    return null;
  }
  // Курс живёт у самого предложения: снимок агента плоский, сценариев и их fx он не видит
  // (см. loadSnapshot). Список snapshot.fx остаётся запасным источником — так устроены
  // документы сценариев, и через них модуль тоже вызывают.
  const ownRate = offer.fx?.rateToRub;
  const rate = typeof ownRate === "number" && ownRate > 0 ? ownRate : rates.get(currency);
  if (rate === undefined) {
    // Нет курса — проблема, а не повод посчитать по курсу 1 (С6).
    problems.push(`${id} — нет курса ${currency} в снимке, цену ${amount} ${currency} посчитать в рублях нельзя`);
    return null;
  }
  return amount * rate;
}
