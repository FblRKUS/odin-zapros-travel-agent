// Самопроверка живого источника билетов на подменённом fetch — без сети и настоящего токена.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { liveFlights, liveSchedule } from "./live.mjs";

const originalFetch = globalThis.fetch;
const originalEnv = { TRAVELPAYOUTS_TOKEN: process.env.TRAVELPAYOUTS_TOKEN, YANDEX_RASP_API_KEY: process.env.YANDEX_RASP_API_KEY };
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const epoch = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi) / 1000;

// Форма ответа снята живым запросом из TAS 2026-09-14: вылет с поясом, длительность в минутах,
// в ссылке — местные времена вылета и прилёта, признак багажа и дата обновления кэша.
function flight(destination, price, minutes, arriveLocal) {
  const t = `HY${epoch(2026, 9, 15, 10, 30)}${epoch(...arriveLocal)}${String(minutes).padStart(6, "0")}TAS${destination}`;
  return {
    origin: "TAS",
    destination,
    airline: "HY",
    flight_number: "91",
    price,
    transfers: 0,
    duration: minutes,
    duration_to: minutes,
    gate: "Uzbekistan airways",
    departure_at: "2026-09-15T10:30:00+05:00",
    link: `/search/TAS1509${destination}1?t=${t}_x_${price}&search_date=14092026&static_fare_key=TY%7CP1%7CH1%7CL0%7CCH0%7CR0%7CTBC0`,
  };
}

test("liveFlights: куда угодно из города, только в другую страну, прилёт и багаж из ссылки", async () => {
  process.env.TRAVELPAYOUTS_TOKEN = "тест";
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) return json([{ code: "TAS", name: "Ташкент", country_code: "UZ" }]);
    if (u.endsWith("/data/ru/cities.json")) {
      return json([{ code: "NMA", name: "Наманган", country_code: "UZ" }, { code: "IST", name: "Стамбул", country_code: "TR" }]);
    }
    return json({ success: true, data: [flight("NMA", 2754, 60, [2026, 9, 15, 11, 30]), flight("IST", 9000, 300, [2026, 9, 15, 13, 30])] });
  };

  const r = await liveFlights({ from: "Ташкент", date: "2026-09-15", abroadOnly: true });
  assert.equal(r.problem, undefined);
  assert.equal(r.offers.length, 1, "Наманган — та же страна, для выезда из страны не годится");
  const [ist] = r.offers;
  assert.equal(ist.route.to, "Стамбул");
  assert.equal(ist.arriveAt, "2026-09-15T13:30:00+03:00", "прилёт — местное время назначения с его поясом");
  assert.equal(ist.priceCovers.baggage, "только ручная кладь");
  assert.equal(ist.checkedAt, "2026-09-14", "показываем, когда обновлялся кэш");
  assert.equal(ist.live, true);
  assert.ok(!urls.some((u) => u.includes("destination=")), "без города назначения — поиск куда угодно");
});

test("liveFlights: сбой источника цен — данными, а не исключением", async () => {
  process.env.TRAVELPAYOUTS_TOKEN = "тест";
  globalThis.fetch = async (url) =>
    String(url).startsWith("https://autocomplete.travelpayouts.com/") ? json([{ code: "TAS", name: "Ташкент", country_code: "UZ" }]) : json({}, 500);
  const r = await liveFlights({ from: "Ташкент", date: "2026-09-15" });
  assert.match(r.problem, /билеты: HTTP 500/);
  assert.ok(r.say);
});

test("liveSchedule: поезд между городами разных стран из Яндекс Расписаний, без цены — price null", async () => {
  process.env.YANDEX_RASP_API_KEY = "секретный-ключ";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) {
      return u.includes(encodeURIComponent("Ташкент"))
        ? json([{ code: "TAS", name: "Ташкент", country_code: "UZ", coordinates: { lon: 69.24, lat: 41.3 } }])
        : json([{ code: "CIT", name: "Шымкент", country_code: "KZ", coordinates: { lon: 69.59, lat: 42.32 } }]);
    }
    if (u.includes("/nearest_settlement/")) return json({ code: u.includes("lat=41.3&") ? "c10335" : "c22176" });
    // Форма снята живым запросом 2026-09-14; вариант с пересадкой приходит без нитки.
    return json({
      segments: [
        {
          thread: { uid: "001YA_0_2", number: "001Ь", title: "Ташкент — Алматы", transport_type: "train" },
          from: { title: "Ташкент-Центральный" },
          to: { title: "Шымкент" },
          departure: "2026-09-15T14:41:00+05:00",
          arrival: "2026-09-15T21:05:00+05:00",
          tickets_info: { et_marker: false, places: [] },
        },
        { has_transfers: true, departure: "2026-09-15T12:00:00+05:00", arrival: "2026-09-15T20:40:00+05:00", details: [] },
      ],
    });
  };

  const r = await liveSchedule({ from: "Ташкент", to: "Шымкент", date: "2026-09-15" });
  assert.equal(r.problem, undefined);
  assert.equal(r.offers.length, 1, "вариант с пересадкой без нитки в предложение не превращаем");
  const [train] = r.offers;
  assert.equal(train.transport, "train");
  assert.equal(train.price, null, "цену Расписания не дали — не выдумываем");
  assert.match(train.title, /поезд 001Ь «Ташкент — Алматы», Ташкент-Центральный 14:41 → Шымкент 21:05, 6 ч 24 мин/);
  assert.match(train.sourceUrl, /fromId=c10335&toId=c22176&when=2026-09-15/);
  assert.ok(!train.sourceUrl.includes("секретный-ключ"), "ключ API не попадает в ссылку для пользователя");
});
