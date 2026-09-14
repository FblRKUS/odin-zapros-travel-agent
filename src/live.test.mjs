// Самопроверка живого источника билетов на подменённом fetch — без сети и настоящего токена.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { liveFlights } from "./live.mjs";

const originalFetch = globalThis.fetch;
const originalToken = process.env.TRAVELPAYOUTS_TOKEN;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.TRAVELPAYOUTS_TOKEN;
  else process.env.TRAVELPAYOUTS_TOKEN = originalToken;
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
