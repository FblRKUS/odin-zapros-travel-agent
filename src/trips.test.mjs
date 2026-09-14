// Самопроверка сборки поездки на подменённых источниках — без сети и браузера.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findTickets, planTrip } from "./trips.mjs";

// Вид транспорта: у фейковых самолётов есть багаж в тарифе, у поездов — нет; этим и различаем.
const leg = (id, component, from, to, departAt, arriveAt, amount, baggage) => ({
  id, component, title: id, route: { from, to }, departAt, arriveAt, price: { amount, currency: "RUB" },
  priceCovers: baggage ? { baggage } : {}, transport: baggage ? "plane" : "train", live: true,
});

// По мотивам визарана из веб-чата 2026-09-14: в Шымкент ходит поезд (дёшево, долго) и летит самолёт (дорого, быстро),
// до Худжанда — ничего.
function fakeSources() {
  const calls = { lodging: [], places: [] };
  const deps = {
    nearestForeignCities: async () => ({ cities: [{ name: "Худжанд", countryCode: "TJ", km: 119 }, { name: "Шымкент", countryCode: "KZ", km: 119 }] }),
    liveSchedule: async (q) => {
      if (q.from === "Ташкент" && q.to === "Шымкент") {
        return { offers: [leg(`train_out_${q.date}`, "transport_out", "Ташкент", "Шымкент", `${q.date}T14:41:00+05:00`, `${q.date}T21:05:00+05:00`, q.date === "2026-09-15" ? 1364 : 1500)] };
      }
      if (q.from === "Шымкент" && q.to === "Ташкент") {
        return { offers: [leg(`train_back_${q.date}`, "transport_back", "Шымкент", "Ташкент", `${q.date}T06:25:00+05:00`, `${q.date}T12:58:00+05:00`, 1376)] };
      }
      return { offers: [] };
    },
    liveFlights: async (q) => {
      if (q.from === "Ташкент" && q.to === "Шымкент" && q.date === "2026-09-15") {
        return { offers: [leg("fly_out", "transport_out", "Ташкент", "Шымкент", "2026-09-15T10:00:00+05:00", "2026-09-15T11:00:00+05:00", 9000, "только ручная кладь")] };
      }
      if (q.from === "Шымкент" && q.date === "2026-09-17") {
        return { offers: [leg("fly_back", "transport_back", "Шымкент", "Ташкент", "2026-09-17T15:00:00+05:00", "2026-09-17T16:00:00+05:00", 8000, "только ручная кладь")] };
      }
      return { offers: [] };
    },
    liveLodging: async (q) => {
      calls.lodging.push(`${q.city} ${q.checkIn} ${q.nights}`);
      return { offers: [{ id: `hotel_${q.checkIn}_${q.nights}`, component: "lodging", title: "Отель", price: { amount: 2626 * q.nights, currency: "RUB" }, live: true }] };
    },
    findCity: async () => ({ coordinates: { lat: 42.32, lon: 69.59 } }),
    airportCoordinates: async () => [69.28, 41.26],
    liveTaxi: async (q) => ({
      offer: { id: `taxi_${q.lodging.id}`, component: "local_transport", title: `Такси: ${q.arrival.label} → жильё`, price: { amount: 500, currency: "RUB" }, forLodgingIds: [q.lodging.id], live: true },
    }),
    placesForGoal: async (q) => {
      calls.places.push(q.goal);
      return { places: [{ name: "Цитадель Шымкента", distanceM: 1200 }], sourceUrl: "https://www.openstreetmap.org/" };
    },
  };
  return { deps, calls };
}

test("planTrip: самый дешёвый — поездом, самый быстрый — самолётом; сумма, ночи и план по дням считает код", async () => {
  const { deps, calls } = fakeSources();
  const r = await planTrip({ from: "Ташкент", abroadOnly: true, dateFrom: "2026-09-15", dateTo: "2026-09-16", stayNights: 2, goal: "history" }, deps);
  assert.equal(r.problem, undefined);
  const [cheap, fast] = r.variants;
  assert.equal(cheap.label, "самый дешёвый");
  assert.deepEqual([cheap.out.id, cheap.back.id, cheap.lodging.id], ["train_out_2026-09-15", "train_back_2026-09-17", "hotel_2026-09-15_2"]);
  assert.equal(cheap.totalRub, 1364 + 1376 + 2626 * 2 + 500, "в сумме и дорога, и жильё, и такси (С1)");
  assert.deepEqual(cheap.localTransport.forLodgingIds, [cheap.lodging.id], "такси посчитано для выбранного жилья");
  assert.match(cheap.localTransport.title, /вокзал/, "поезд приходит на вокзал, а не в аэропорт");
  assert.equal(fast.label, "самый быстрый");
  assert.deepEqual([fast.out.id, fast.back.id], ["fly_out", "fly_back"]);
  assert.equal(fast.travelMinutes, 120);
  assert.match(cheap.dayPlan.title, /Цитадель Шымкента \(1,2 км\)/);
  assert.ok(r.checked.some((c) => c.startsWith("Худжанд")), "что проверено и отсеяно — тоже в ответе");
  assert.ok(calls.lodging.length <= 4, "жильё ищется только для короткого списка кандидатов");

  // «Самый дешёвый, но только самолётом»: поезд дешевле, но вид транспорта — жёсткое условие.
  const planeOnly = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, transport: ["plane"] }, deps);
  assert.deepEqual(planeOnly.variants.map((v) => [v.out.id, v.back.id]), [["fly_out", "fly_back"]], "ни одного поезда ни туда, ни обратно");

  const fastFirst = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, priority: "fastest" }, deps);
  assert.equal(fastFirst.variants[0].label, "самый быстрый", "приоритет «быстрее» ставит быстрый вариант первым");
});

test("planTrip: лимиты отсекают, прибытие в 06:xx просит спросить про ночь, без ночей жильё не ищется, входы — данными", async () => {
  const { deps, calls } = fakeSources();
  const limited = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, maxTotalRub: 5000 }, deps);
  assert.equal(limited.variants.length, 0);
  assert.ok(limited.checked.some((c) => /дороже общего лимита 5000/.test(c)));

  deps.liveFlights = async () => ({ offers: [] });
  deps.liveSchedule = async (q) =>
    q.from === "Ташкент"
      ? { offers: [leg("early", "transport_out", "Ташкент", "Шымкент", "2026-09-15T01:00:00+05:00", "2026-09-15T06:30:00+05:00", 1000)] }
      : { offers: [leg("late", "transport_back", "Шымкент", "Ташкент", `${q.date}T18:00:00+05:00`, `${q.date}T23:00:00+05:00`, 1000)] };
  const early = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 1 }, deps);
  assert.match(early.variants[0].notes.join(" "), /нужна ли ночь накануне/);
  assert.equal(early.variants[0].nights, 1, "без ответа пользователя ночь накануне при 06:xx не берём");
  const withEve = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 1, nightBefore: true }, deps);
  assert.equal(withEve.variants[0].nights, 2);

  calls.lodging.length = 0;
  const sameDay = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 0 }, deps);
  assert.equal(sameDay.variants[0].lodging, null);
  assert.deepEqual(calls.lodging, []);

  assert.match((await planTrip({ from: "Ташкент", dateFrom: "2026-09-15", stayNights: 2 }, deps)).problem, /to или abroadOnly/);
  assert.match((await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15" }, deps)).problem, /stayNights/);
});

test("findTickets: туда и обратно по возрастанию цены, багаж «с багажом» отсекает тарифы без него", async () => {
  const { deps } = fakeSources();
  const r = await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", returnDate: "2026-09-17" }, deps);
  assert.deepEqual(r.outs.map((o) => o.id), ["train_out_2026-09-15", "fly_out"]);
  assert.deepEqual(r.backs.map((o) => o.id), ["train_back_2026-09-17", "fly_back"]);
  const bag = await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", baggage: "checked" }, deps);
  assert.deepEqual(bag.outs.map((o) => o.id), ["train_out_2026-09-15"], "у самолёта только ручная кладь, у поезда багаж не ограничен");
});
