// Задачи поверх живых источников: перебор вариантов делает код, модель выбирает и объясняет.
// Решение автора 2026-09-14 — «писать тулы для ИИ под разные задачи»: визаран трижды разваливался, потому что
// модель сама обходила направления, дни, обратный путь и жильё и теряла нить на десятом шаге.
import { DAY_MS } from "./sources.mjs";
import { liveFlights, liveLodging, liveSchedule, nearestForeignCities } from "./live.mjs";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_WINDOW_DAYS = 4;
const addDays = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
const rub = (o) => (o?.price?.currency === "RUB" && Number.isFinite(o.price.amount) ? o.price.amount : null);

/**
 * Поездка туда и обратно под ключ.
 * to — город назначения, или ничего вместе с abroadOnly: тогда ближайшие города других стран.
 * dateFrom..dateTo — окно выезда (до 4 дней); stayNights — сколько ночей провести на месте (0 — вернуться в тот же день).
 * Успех: { options: [{ city, totalRub, nights, out, back, lodging, lodgingNote }], checked: [...], days }.
 * Неудача: { problem, say }.
 */
export async function findRoundTrip(args = {}, deps = { liveFlights, liveLodging, liveSchedule, nearestForeignCities }) {
  const { from, to, abroadOnly = false, dateFrom, dateTo = dateFrom, stayNights, guests = 1, privateRoomOnly = false } = args;
  if (typeof from !== "string" || !from.trim()) return { problem: "from — нужен город отправления", say: "Не понял, откуда ехать." };
  if (!to && abroadOnly !== true) return { problem: "нужен to или abroadOnly", say: "Не понял, куда ехать." };
  if (!ISO_DAY.test(dateFrom ?? "") || !ISO_DAY.test(dateTo ?? "") || dateTo < dateFrom) {
    return { problem: "dateFrom/dateTo — даты YYYY-MM-DD, dateTo не раньше dateFrom", say: "Не понял даты выезда." };
  }
  if (!Number.isInteger(stayNights) || stayNights < 0 || stayNights > 14) {
    return { problem: "stayNights — целое от 0 до 14", say: "Не понял, на сколько ночей поездка." };
  }
  const days = [];
  for (let d = dateFrom; d <= dateTo && days.length < MAX_WINDOW_DAYS; d = addDays(d, 1)) days.push(d);

  let cities = [{ name: to }];
  if (!to) {
    const near = await deps.nearestForeignCities(from, 6);
    if (near.problem) return { problem: near.problem, say: near.say };
    cities = near.cities;
  }

  // Дорога на день: поезда и автобусы из Расписаний (цены поездов со страницы) и авиабилеты из кэша.
  // Без цены вариант в сумму не сложить — такие не берём. Одинаковые поиски не повторяем.
  const memo = new Map();
  const legs = (q) => {
    const key = `${q.from}|${q.to}|${q.date}|${q.component}`;
    if (!memo.has(key)) {
      memo.set(
        key,
        Promise.all([deps.liveSchedule(q), deps.liveFlights(q)]).then(([ground, air]) =>
          [...(ground.offers ?? []), ...(air.offers ?? [])].filter((o) => rub(o) !== null).sort((a, b) => rub(a) - rub(b)),
        ),
      );
    }
    return memo.get(key);
  };

  const checked = [];
  const candidates = [];
  for (const city of cities) {
    const outs = [];
    for (const date of days) outs.push(...(await legs({ from, to: city.name, date, component: "transport_out" })));
    if (outs.length === 0) {
      checked.push(`${city.name}: дороги туда с ценой на ${days.join(", ")} нет`);
      continue;
    }
    // Обратный путь — для двух самых дешёвых вариантов туда: каждый поиск поездов — заход браузера за ценами.
    for (const out of outs.sort((a, b) => rub(a) - rub(b)).slice(0, 2)) {
      const backDay = addDays(out.arriveAt.slice(0, 10), stayNights);
      const backs = (await legs({ from: city.name, to: from, date: backDay, component: "transport_back" })).filter(
        (b) => Date.parse(b.departAt) > Date.parse(out.arriveAt),
      );
      if (backs.length === 0) {
        checked.push(`${city.name}: обратно ${backDay} с ценой нет`);
        continue;
      }
      candidates.push({ city: city.name, out, back: backs[0] });
    }
  }

  // Жильё — только на ночи на месте (С8: ночь в пути — не ночь жилья) и только для трёх самых дешёвых по дороге.
  const stays = new Map();
  const options = [];
  for (const c of candidates.sort((a, b) => rub(a.out) + rub(a.back) - (rub(b.out) + rub(b.back))).slice(0, 3)) {
    const arriveDay = c.out.arriveAt.slice(0, 10);
    const firstNight = Number(c.out.arriveAt.slice(11, 13)) < 6 ? addDays(arriveDay, -1) : arriveDay;
    const nights = Math.max(0, Math.round((Date.parse(c.back.departAt.slice(0, 10)) - Date.parse(firstNight)) / DAY_MS));
    let lodging = null;
    let lodgingNote = nights === 0 ? "жильё не нужно — ночей на месте нет" : null;
    if (nights > 0) {
      const key = `${c.city}|${firstNight}|${nights}`;
      if (!stays.has(key)) stays.set(key, deps.liveLodging({ city: c.city, checkIn: firstNight, nights, guests, privateRoomOnly }));
      const found = await stays.get(key);
      lodging = (found.offers ?? []).find((o) => rub(o) !== null) ?? null;
      if (!lodging) lodgingNote = `жильё на ${nights} ноч. с ${firstNight} не нашлось${found.say ? `: ${found.say}` : ""}`;
    }
    options.push({ city: c.city, totalRub: rub(c.out) + rub(c.back) + (lodging ? rub(lodging) : 0), nights, out: c.out, back: c.back, lodging, lodgingNote });
  }
  options.sort((a, b) => a.totalRub - b.totalRub);
  return { options, checked: [...new Set(checked)], days };
}
