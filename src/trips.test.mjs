// Самопроверка сборки поездки туда и обратно на подменённых источниках — без сети и браузера.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findRoundTrip } from "./trips.mjs";

const leg = (id, component, from, to, departAt, arriveAt, amount) => ({
  id, component, title: id, route: { from, to }, departAt, arriveAt, price: { amount, currency: "RUB" }, live: true,
});

// Визаран из Ташкента по мотивам веб-чата 2026-09-14: в Шымкент ходит поезд с ценой, до Худжанда — ничего.
function fakeSources() {
  const calls = { lodging: [] };
  return {
    calls,
    deps: {
      nearestForeignCities: async () => ({ cities: [{ name: "Худжанд", countryCode: "TJ", km: 119 }, { name: "Шымкент", countryCode: "KZ", km: 119 }] }),
      liveFlights: async () => ({ offers: [] }),
      liveSchedule: async (q) => {
        if (q.from === "Ташкент" && q.to === "Шымкент") {
          return { offers: [leg(`out_${q.date}`, "transport_out", "Ташкент", "Шымкент", `${q.date}T14:41:00+05:00`, `${q.date}T21:05:00+05:00`, q.date === "2026-09-15" ? 1364 : 1500)] };
        }
        if (q.from === "Шымкент" && q.to === "Ташкент") {
          return { offers: [leg(`back_${q.date}`, "transport_back", "Шымкент", "Ташкент", `${q.date}T06:25:00+05:00`, `${q.date}T12:58:00+05:00`, 1376)] };
        }
        return { offers: [] };
      },
      liveLodging: async (q) => {
        calls.lodging.push(`${q.city} ${q.checkIn} ${q.nights}`);
        return { offers: [{ id: `hotel_${q.checkIn}`, component: "lodging", title: "Отель", price: { amount: 2626 * q.nights, currency: "RUB" }, live: true }] };
      },
    },
  };
}

test("findRoundTrip: визаран — самый дешёвый вариант туда, обратно через N ночей, жильё только на ночи на месте", async () => {
  const { deps, calls } = fakeSources();
  const r = await findRoundTrip({ from: "Ташкент", abroadOnly: true, dateFrom: "2026-09-15", dateTo: "2026-09-16", stayNights: 2 }, deps);
  assert.equal(r.problem, undefined);
  const [best] = r.options;
  assert.equal(best.city, "Шымкент");
  assert.equal(best.out.id, "out_2026-09-15");
  assert.equal(best.back.id, "back_2026-09-17", "обратно через 2 ночи после прибытия");
  assert.equal(best.nights, 2);
  assert.equal(best.lodging.id, "hotel_2026-09-15");
  assert.equal(best.totalRub, 1364 + 1376 + 2626 * 2, "сумму считает код");
  assert.deepEqual(calls.lodging, ["Шымкент 2026-09-15 2", "Шымкент 2026-09-16 2"]);
  assert.ok(r.checked.some((c) => c.startsWith("Худжанд")), "что проверено и не нашлось — тоже в ответе");
});

test("findRoundTrip: без ночей на месте жильё не ищется; неверные входы — данными", async () => {
  const { deps, calls } = fakeSources();
  deps.liveSchedule = async (q) =>
    q.from === "Ташкент"
      ? { offers: [leg("out", "transport_out", "Ташкент", "Шымкент", "2026-09-15T07:00:00+05:00", "2026-09-15T12:00:00+05:00", 1000)] }
      : { offers: [leg("back", "transport_back", "Шымкент", "Ташкент", "2026-09-15T18:00:00+05:00", "2026-09-15T23:00:00+05:00", 1000)] };
  const r = await findRoundTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 0 }, deps);
  assert.equal(r.options[0].lodging, null);
  assert.match(r.options[0].lodgingNote, /жильё не нужно/);
  assert.deepEqual(calls.lodging, []);

  assert.match((await findRoundTrip({ from: "Ташкент", dateFrom: "2026-09-15", stayNights: 2 }, deps)).problem, /to или abroadOnly/);
  assert.match((await findRoundTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 1.5 }, deps)).problem, /stayNights/);
});
