// Offline unit tests (no network): node test/unit.mjs
import assert from "node:assert/strict";
import { XMLParser } from "fast-xml-parser";
import { decode, encode, unescapeText } from "../src/soap.js";
import { Drebedengi, accumUpdatePayload, objectUpdatePayload, toApiDateTime } from "../src/api.js";

let n = 0;
const t = (name, fn) => {
  fn();
  n++;
  console.log(`PASS ${name}`);
};

t("unescapeText is single-pass", () => {
  assert.equal(unescapeText("T&amp;T &lt;b&gt;"), "T&T <b>");
  assert.equal(unescapeText("&amp;amp;"), "&amp;"); // literal "&amp;" typed by the user survives
  assert.equal(unescapeText("&quot;q&quot;"), "&quot;q&quot;"); // server does not escape quotes
  assert.equal(unescapeText(5), 5);
});

t("encode escapes text and strips control chars", () => {
  assert.equal(encode("c", 'a&b<c>"\x01'), '<c xsi:type="xsd:string">a&amp;b&lt;c&gt;&quot;</c>');
  assert.match(encode("m", { a: 1, b: undefined }), /^<m xsi:type="ns2:Map"><item>.*<\/item><\/m>$/);
  assert.ok(!encode("m", { a: 1, b: undefined }).includes(">b<"));
});

t("decode maps, arrays and escaped strings", () => {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@",
    removeNSPrefix: true,
    parseTagValue: false,
    trimValues: false,
    isArray: (name) => name === "item",
  });
  const xml =
    `<r xsi:type="SOAP-ENC:Array"><item xsi:type="ns2:Map">` +
    `<item><key xsi:type="xsd:string">id</key><value xsi:type="xsd:string">7</value></item>` +
    `<item><key xsi:type="xsd:string">comment</key><value xsi:type="xsd:string">T&amp;amp;T</value></item>` +
    `<item><key xsi:type="xsd:string">n</key><value xsi:type="xsd:int">3</value></item>` +
    `</item></r>`;
  assert.deepEqual(decode(parser.parse(xml).r), [{ id: "7", comment: "T&T", n: 3 }]);
});

t("toApiDateTime", () => {
  assert.equal(toApiDateTime("2026-01-02 03:04"), "2026-01-02 03:04:00");
  assert.equal(toApiDateTime("2020-01-02"), "2020-01-02 12:00:00");
  assert.throws(() => toApiDateTime("02.01.2026"));
});

// Fake reference data + canned getRecordList answer.
const places = [
  { id: "1", name: "Кошелёк", parent_id: "-1", is_hidden: "f", is_for_duty: "f" },
  { id: "2", name: "Копилка", parent_id: "-1", is_hidden: "f", is_for_duty: "f" },
  { id: "3", name: "Сергей", parent_id: "-1", is_hidden: "t", is_for_duty: "t" },
];
const currencies = [
  { id: "10", code: "RUB", name: "руб", is_default: "t" },
  { id: "11", code: "", name: "CNY", is_default: "f" },
];
const byId = (a) => new Map(a.map((o) => [String(o.id), o]));
function fake(records, balance = []) {
  const d = new Drebedengi({ login: "x", password: "y" });
  const cache = {
    places, placeById: byId(places),
    categories: [{ id: "20", name: "Еда", parent_id: "-1" }], categoryById: byId([{ id: "20", name: "Еда", parent_id: "-1" }]),
    sources: [], sourceById: new Map(), tags: [], tagById: new Map(),
    currencies, currencyById: byId(currencies), defaultCurrency: currencies[0],
  };
  d.ref = async () => cache;
  d.call = async (m) => (m === "getBalance" ? balance : records);
  return d;
}

{
  const d = fake([
    { id: "101", operation_type: 5, place_id: "1", budget_object_id: "1", sum: "-140000", currency_id: "10", operation_date: "2024-01-12 14:07:30", server_change_id: "100" },
    { id: "100", operation_type: 5, place_id: "1", budget_object_id: "1", sum: "40000", currency_id: "11", operation_date: "2024-01-12 14:07:30", server_change_id: "101" },
    { id: "201", operation_type: 4, place_id: "1", budget_object_id: "2", sum: "-5000", currency_id: "10", operation_date: "2024-01-11 10:00:00", server_move_id: "200" },
    { id: "200", operation_type: 4, place_id: "2", budget_object_id: "1", sum: "5000", currency_id: "10", operation_date: "2024-01-11 10:00:00", server_move_id: "201" },
    { id: "300", operation_type: 3, place_id: "1", budget_object_id: "20", sum: "-999", currency_id: "10", operation_date: "2024-01-10 10:00:00", comment: "обед" },
  ]);
  const r = await d.transactions({ period: "all_time" });
  assert.equal(r.total, 3);
  const [ex, tr, exp] = r.transactions;
  assert.deepEqual([ex.id, ex.amount, ex.currency, ex.to_amount, ex.to_currency], [101, -1400, "RUB", 400, "CNY"]);
  assert.deepEqual([tr.id, tr.amount, tr.to_amount, tr.to_account], [201, -50, 50, "Копилка"]);
  assert.equal(exp.category, "Еда");
  assert.deepEqual(r.sums, { expense_RUB: -9.99 });
  n++;
  console.log("PASS transactions: merged rows, sums only over expenses/incomes");
}

{
  const d = fake([], [
    { place_id: "1", currency_id: "10", sum: "10000", is_for_duty: "f" },
    { place_id: "3", currency_id: "10", sum: "-6000000", is_for_duty: "t" },
  ]);
  const b = await d.balance();
  assert.deepEqual(b.accounts.map((a) => a.account), ["Кошелёк"]);
  assert.deepEqual(b.debts, [{ account_id: 3, account: "Сергей", hidden: true, balances: { RUB: -60000 }, is_credit_card: undefined }]);
  assert.deepEqual(b.debts_total_by_currency, { RUB: -60000 });
  n++;
  console.log("PASS balance: hidden debt account with non-zero balance is shown");
}

{
  const d = fake([]);
  assert.equal((await d.resolvePlace("кошелек")).id, "1");
  assert.equal((await d.resolvePlace("Сергей")).id, "3"); // debt account by name
  assert.equal((await d.resolveCurrency("CNY")).id, "11"); // currency without a code, by name
  await assert.rejects(() => d.resolvePlace("нет такого"), /Счёт\/место хранения/);
  n++;
  console.log("PASS resolve: debt accounts and code-less currencies by name");
}

// ---- directory management, savings, SMS parsing (calls are recorded, nothing goes to the network)

const cats = [
  { id: "20", name: "Еда", parent_id: "-1", is_hidden: "f", sort: "20", description: "" },
  { id: "21", name: "Кафе", parent_id: "20", is_hidden: "f", sort: "21", description: "обеды" },
  { id: "22", name: "Транспорт", parent_id: "-1", is_hidden: "f", sort: "22", description: "" },
];
const srcs = [{ id: "30", name: "Зарплата", parent_id: "-1", is_hidden: "f", sort: "30", description: "" }];
const tagList = [{ id: "40", name: "Отпуск", parent_id: "-1", is_hidden: "f", is_family: "t", sort: "40", user_id: "9", family_id: "5" }];
/** Drebedengi with fake reference data; `handler(method, argsObject)` answers SOAP calls. */
function fakeWith(handler) {
  const d = new Drebedengi({ login: "me@example.com", password: "y" });
  const cache = {
    places, placeById: byId(places),
    categories: cats, categoryById: byId(cats),
    sources: srcs, sourceById: byId(srcs),
    tags: tagList, tagById: byId(tagList),
    currencies, currencyById: byId(currencies), defaultCurrency: currencies[0],
  };
  d.ref = async () => cache;
  d.calls = [];
  d.call = async (m, args = []) => {
    const a = Object.fromEntries(args);
    d.calls.push([m, a]);
    return handler(m, a);
  };
  return d;
}

t("objectUpdatePayload: full record per kind, types normalised", () => {
  assert.deepEqual(objectUpdatePayload("category", cats[1]), {
    server_id: 21, name: "Кафе", is_hidden: false, sort: 21, parent_id: 20, type: 3, is_for_duty: false, description: "обеды",
  });
  assert.deepEqual(objectUpdatePayload("tag", tagList[0]), { server_id: 40, name: "Отпуск", is_hidden: false, sort: 40, parent_id: -1, is_family: true });
  const acc = objectUpdatePayload("account", {
    id: "7", name: "Карта", is_hidden: "t", sort: "7", parent_id: null, is_for_duty: "f", is_autohide: "f",
    is_credit_card: "t", icon_id: "16", description: null, purse_of_nuid: "1000000000539",
  });
  assert.equal(acc.parent_id, -1);
  assert.equal(acc.is_hidden, true);
  assert.equal(acc.is_credit_card, true);
  assert.equal(acc.purse_of_nuid, "1000000000539"); // kept as is: a user's personal wallet
  assert.equal(acc.description, "");
  assert.throws(() => objectUpdatePayload("currency", {}));
});

{
  let setResult = (list) => list.map((x) => ({ server_id: x.server_id, status: "updated" }));
  const d = fakeWith((m, a) => {
    if (m === "getCategoryList") return cats.filter((c) => a.idList.includes(Number(c.id)));
    if (m === "setCategoryList") return setResult(a.list);
    throw new Error(`unexpected ${m}`);
  });
  const res = await d.updateObject("category", "кафе", { name: "Кафе и рестораны", hidden: true, parent: "Транспорт" });
  const [, sent] = d.calls.find(([m]) => m === "setCategoryList");
  assert.deepEqual(sent.list, [{ server_id: 21, name: "Кафе и рестораны", is_hidden: true, sort: 21, parent_id: 22, type: 3, is_for_duty: false, description: "обеды" }]);
  assert.deepEqual(res.before, { name: "Еда / Кафе", hidden: false });
  assert.deepEqual(res.after, { name: "Транспорт / Кафе и рестораны", hidden: true });

  await d.updateObject("category", 21, { parent: "root" });
  assert.equal(d.calls.at(-1)[1].list[0].parent_id, -1);
  await assert.rejects(() => d.updateObject("category", "Еда", { parent: "Кафе" }), /внутрь самого себя/);
  await assert.rejects(() => d.updateObject("category", "Еда", {}), /Нечего менять/);
  await assert.rejects(() => d.updateObject("tag", "Отпуск", { description: "x" }), /У тегов нет описания/);
  setResult = () => [];
  await assert.rejects(() => d.updateObject("category", "Еда", { name: "Еда!" }), /не подтвердил/);
  n++;
  console.log("PASS updateObject: re-read, full payload, move/root, cycle and error checks");
}

{
  const d = fakeWith((m) => (m === "deleteObject" ? 1 : null));
  assert.deepEqual(await d.deleteObject("tag", "отпуск"), { deleted: { kind: "tag", id: 40, name: "Отпуск" } });
  assert.deepEqual(d.calls.at(-1), ["deleteObject", { id: 40, type: "tag" }]);
  await d.deleteObject("account", "Копилка");
  assert.deepEqual(d.calls.at(-1), ["deleteObject", { id: 2, type: "object" }]);
  n++;
  console.log("PASS deleteObject: deleteObject type per kind");
}

const accums = [
  { id: "1", name: "Квартира", sum_need: "250000000", sum_currency_id: "10", user_id: "9", place_id: "2", is_family: "f", created: "2012-01-22 21:18:38",
    date_from: "2012-01-22 00:00:00", date_to: "1425672000", pay_period: "30", pay_period_sum: "5500000", comment: "", priority: "1", is_accum: "t", order_id: "500" },
  { id: "2", name: "Сыр", sum_need: null, sum_currency_id: "10", user_id: "9", place_id: null, is_family: "t", created: "2012-01-22 21:09:18",
    date_from: null, date_to: null, pay_period: null, pay_period_sum: null, comment: "твёрдый", priority: "2", is_accum: "f", order_id: "600" },
  { id: "3", name: "Батарейки", sum_need: "15000", sum_currency_id: "10", user_id: "9", place_id: null, is_family: "f", created: "2012-01-22 21:09:18",
    date_from: null, date_to: null, pay_period: null, pay_period_sum: null, comment: "", priority: "3", is_accum: "f", order_id: "601" },
];

t("accumUpdatePayload: null sum_need becomes 0, other nulls stay", () => {
  const p = accumUpdatePayload(accums[1]);
  assert.equal(p.sum_need, 0);
  assert.equal(p.place_id, null);
  assert.equal(p.pay_period, null);
  assert.equal(p.is_accum, false);
  assert.equal(p.is_family, true);
  assert.equal(p.order_id, 600);
});

{
  const d = fakeWith((m) => (m === "getAccumList" ? accums : m === "getOrderList" ? [{ id: "600", name: "Магазин", is_family: "t" }] : null));
  const s = await d.savings();
  assert.deepEqual(s.goals, [{
    id: 1, name: "Квартира", target_amount: 2500000, currency: "RUB", comment: undefined, shared: false, account: "Копилка",
    date_from: "2012-01-22", date_to: "2015-03-06", pay_period_days: 30, pay_period_amount: 55000,
  }]);
  assert.deepEqual(s.shopping_lists.map((l) => [l.id, l.name, l.items.map((i) => i.name)]), [[600, "Магазин", ["Сыр"]], [601, "Список 601", ["Батарейки"]]]);
  assert.equal(s.shopping_lists[1].items[0].price, 150);
  assert.equal(s.shopping_lists[0].items[0].price, undefined);
  n++;
  console.log("PASS savings: goals vs shopping lists, dates and amounts");
}

{
  let orders = [{ id: "600", name: "Магазин", is_family: "t" }];
  const d = fakeWith((m, a) => {
    if (m === "getOrderList") return orders;
    if (m === "getUserIdByLogin") return "1000000000539";
    if (m === "setAccumList") return a.list.map((x) => ({ server_id: "77", status: "inserted", client_id: x.client_id }));
    if (m === "getAccumList") return accums.filter((x) => a.idList.includes(Number(x.id)));
    throw new Error(`unexpected ${m}`);
  });
  const item = await d.addShoppingItem({ name: "Хлеб", price: 55.5 });
  const [, sent] = d.calls.find(([m]) => m === "setAccumList");
  const rec = sent.list[0];
  assert.equal(d.calls.find(([m]) => m === "getUserIdByLogin")[1].login, "me@example.com");
  assert.deepEqual(
    [rec.name, rec.sum_need, rec.sum_currency_id, rec.user_id, rec.place_id, rec.is_family, rec.is_accum, rec.order_id],
    ["Хлеб", 5550, 10, 1000000000539, null, true, false, 600],
  );
  assert.deepEqual([item.id, item.name, item.price, item.list], [77, "Хлеб", 55.5, "Магазин"]);
  assert.equal((await d.addShoppingItem({ name: "Соль" })).price, undefined);
  assert.equal(d.calls.filter(([m]) => m === "getUserIdByLogin").length, 1); // cached
  orders = [...orders, { id: "601", name: "Хозтовары", is_family: "f" }];
  await assert.rejects(() => d.addShoppingItem({ name: "Мыло" }), /Укажите список/);
  await d.addShoppingItem({ name: "Мыло", list: "хозтовары" });
  assert.equal(d.calls.at(-1)[1].list[0].order_id, 601);
  orders = [];
  await assert.rejects(() => d.addShoppingItem({ name: "Мыло" }), /веб-версии/);
  n++;
  console.log("PASS addShoppingItem: payload, default list, list by name, user id cached");
}

{
  const d = fakeWith((m, a) => {
    if (m === "getAccumList") return accums.filter((x) => a.idList.includes(Number(x.id)));
    if (m === "getOrderList") return [{ id: "600", name: "Магазин" }, { id: "601", name: "Хозтовары" }];
    if (m === "setAccumList") return a.list.map((x) => ({ server_id: x.server_id, status: "updated" }));
    if (m === "deleteObject") return 1;
    throw new Error(`unexpected ${m}`);
  });
  const r = await d.updateSavingsItem(2, { amount: 420, list: "хозтовары", comment: "" });
  const sent = d.calls.find(([m]) => m === "setAccumList")[1].list[0];
  assert.deepEqual([sent.server_id, sent.sum_need, sent.order_id, sent.comment, sent.created], [2, 42000, 601, "", "2012-01-22 21:09:18"]);
  assert.deepEqual([r.before.price, r.after.price, r.after.list], [undefined, 420, "Хозтовары"]);
  await assert.rejects(() => d.updateSavingsItem(1, { list: "Магазин" }), /только к покупкам/);
  await assert.rejects(() => d.updateSavingsItem(99, { name: "x" }), /не найдена/);
  assert.equal((await d.deleteSavingsItem(3)).deleted.name, "Батарейки");
  assert.deepEqual(d.calls.at(-1), ["deleteObject", { id: 3, type: "accum" }]);
  n++;
  console.log("PASS updateSavingsItem / deleteSavingsItem");
}

{
  const parsed = [
    { sum: "-34990", date: "2026-12-03 20:26:11", cur: "10", bal: "1000000", acc: "1234", type: "3", is_defaultdate: "true", place_from_id: "1", cat_id: "21", comment: "[Автоввод]" },
    null,
    { sum: "300000", date: "2026-11-12 14:05:00", cur: "10", bal: "", acc: "1234", type: "4", is_defaultdate: "false", place_from_id: "1", place_to_id: "2", comment: "[Автоввод]" },
    { sum: "500000", date: "2026-11-12 10:00:00", cur: "10", bal: "", acc: "1234", type: "2", is_defaultdate: "false" }, // no account, no source
  ];
  const d = fakeWith((m, a) => {
    if (m === "parseTextData") return parsed;
    if (m === "setRecordList") return a.list.map((x, i) => ({ server_id: String(900 + i), status: "inserted", client_id: x.client_id }));
    throw new Error(`unexpected ${m}`);
  });
  const texts = ["Покупка 349.90р", "привет", "Снятие 3000р 12.11.2026 14:05", "Зачисление 5000р"];
  const preview = await d.parseText(texts, { account: "Кошелёк", category: "Еда" });
  const [, pa] = d.calls[0];
  assert.deepEqual([pa.defPlaceFromId, pa.defCatId, pa.defSrcId, pa.defPlaceToId], ["1", "20", "0", "0"]);
  assert.equal(preview.saved, false);
  const [p0, p1, p2] = preview.results;
  assert.deepEqual([p0.type, p0.amount, p0.account, p0.category, p0.card, p0.balance_after, p0.date_from_text], ["expense", -349.9, "Кошелёк", "Еда / Кафе", "1234", 10000, false]);
  assert.deepEqual(p1, { index: 1, text: "привет", recognized: false });
  assert.deepEqual([p2.type, p2.account, p2.to_account, p2.date], ["transfer", "Кошелёк", "Копилка", "2026-11-12 14:05:00"]);
  assert.equal(d.calls.some(([m]) => m === "setRecordList"), false);

  const saved = await d.parseText(texts, { save: true });
  const recs = d.calls.find(([m]) => m === "setRecordList")[1].list;
  assert.equal(recs.length, 3); // expense + two transfer halves; the income has no account/source
  assert.deepEqual([recs[0].sum, recs[0].budget_object_id, recs[0].operation_type], [-34990, 21, 3]);
  assert.notEqual(recs[0].operation_date, "2026-12-03 20:26:11"); // no date in the text: local "now"
  assert.deepEqual([recs[1].sum, recs[1].place_id, recs[1].budget_object_id, recs[2].sum, recs[2].client_move_id], [-300000, 1, 2, 300000, recs[1].client_id]);
  assert.equal(recs[1].operation_date, "2026-11-12 14:05:00");
  assert.equal(saved.saved_count, 2);
  assert.deepEqual([saved.results[0].id, saved.results[2].id], [900, 901]);
  assert.match(saved.results[3].not_saved, /не определён счёт/);
  await assert.rejects(() => d.parseText([]), /непустой список/);
  n++;
  console.log("PASS parseText: preview rows, defaults, save builds expense + transfer, skips incomplete");
}


// ---- receipts and transfer/exchange edits

{
  let seq = 500;
  const d = fakeWith((m, a) => {
    if (m === "setRecordList") return a.list.map((x) => ({ client_id: x.client_id, server_id: String(seq++), status: "inserted" }));
    throw new Error(`unexpected ${m}`);
  });
  const res = await d.addReceipt(3, {
    items: [{ amount: 120.5, category: "кафе" }, { amount: 79.5, category: "Транспорт", comment: "проезд" }],
    account: "Кошелёк", date: "2026-12-18 10:15", comment: "Пятёрочка",
  });
  const recs = d.calls.find(([m]) => m === "setRecordList")[1].list;
  assert.equal(recs.length, 2);
  assert.ok(recs[0].group_id > 0 && recs[0].group_id === recs[1].group_id);
  assert.deepEqual(recs.map((x) => [x.sum, x.budget_object_id, x.place_id, x.operation_type, x.comment, x.operation_date]), [
    [-12050, 21, 1, 3, "Пятёрочка", "2026-12-18 10:15:00"],
    [-7950, 22, 1, 3, "проезд", "2026-12-18 10:15:00"],
  ]);
  assert.deepEqual(res.items.map((x) => [x.id, x.category, x.receipt_group_id]), [[500, "Еда / Кафе", recs[0].group_id], [501, "Транспорт", recs[0].group_id]]);
  assert.equal(res.total, -200);
  const inc = await d.addReceipt(2, { items: [{ amount: 1, category: "Зарплата" }, { amount: 2, category: 30 }], account: 1 });
  assert.deepEqual(d.calls.at(-1)[1].list.map((x) => [x.sum, x.operation_type]), [[100, 2], [200, 2]]);
  assert.equal(inc.total, 3);
  await assert.rejects(() => d.addReceipt(3, { items: [{ amount: 1, category: "Еда" }], account: 1 }), /две позиции/);
  await assert.rejects(() => d.addReceipt(3, { items: [{ amount: 1, category: "Еда" }, { amount: 0, category: "Еда" }], account: 1 }), /положительным/);
  n++;
  console.log("PASS addReceipt: one group_id, per-item category/comment, income sign, checks");
}

{
  const tr = [
    { id: "201", operation_type: 4, place_id: "1", budget_object_id: "2", sum: "-5000", currency_id: "10", operation_date: "2024-01-11 10:00:00", server_move_id: "200", comment: "" },
    { id: "200", operation_type: 4, place_id: "2", budget_object_id: "1", sum: "5000", currency_id: "10", operation_date: "2024-01-11 10:00:00", server_move_id: "201", comment: "" },
  ];
  const ex = [
    { id: "101", operation_type: 5, place_id: "1", budget_object_id: "1", sum: "-140000", currency_id: "10", operation_date: "2024-01-12 14:07:30", server_change_id: "100" },
    { id: "100", operation_type: 5, place_id: "1", budget_object_id: "1", sum: "40000", currency_id: "11", operation_date: "2024-01-12 14:07:30", server_change_id: "101" },
  ];
  const all = [...tr, ...ex];
  const d = fakeWith((m, a) => {
    if (m === "getRecordList") return all.filter((x) => a.idList.includes(Number(x.id)));
    if (m === "setRecordList") return a.list.map((x) => ({ server_id: x.server_id, status: "updated" }));
    throw new Error(`unexpected ${m}`);
  });
  // a transfer, addressed by its incoming half
  const t1 = await d.updateRecord(200, { amount: 75, to_account: "Сергей", date: "2024-01-15", comment: "долг" });
  const sent = d.calls.at(-1)[1].list;
  assert.deepEqual(sent.map((x) => [x.server_id, x.server_move_id, x.place_id, x.budget_object_id, x.sum, x.comment, x.operation_date]), [
    [201, 200, 1, 3, -7500, "долг", "2024-01-15 12:00:00"],
    [200, 201, 3, 1, 7500, "долг", "2024-01-15 12:00:00"],
  ]);
  assert.deepEqual([t1.before.amount, t1.before.to_account], [-50, "Копилка"]);
  assert.deepEqual([t1.after.id, t1.after.amount, t1.after.to_amount, t1.after.account, t1.after.to_account], [201, -75, 75, "Кошелёк", "Сергей"]);
  await assert.rejects(() => d.updateRecord(201, { account: "Копилка" }), /совпадают/); // from = to
  await assert.rejects(() => d.updateRecord(201, { category: "Еда" }), /нет категории/);
  await assert.rejects(() => d.updateRecord(201, { to_amount: 1 }), /только для обмена/);
  // an exchange: sold / bought amounts and currencies, other account for the bought side
  const e1 = await d.updateRecord(101, { amount: 1500, to_amount: 420, to_account: "Копилка" });
  assert.deepEqual(d.calls.at(-1)[1].list.map((x) => [x.server_id, x.server_change_id, x.place_id, x.budget_object_id, x.sum, x.currency_id]), [
    [101, 100, 1, 2, -150000, 10],
    [100, 101, 2, 1, 42000, 11],
  ]);
  assert.deepEqual([e1.after.amount, e1.after.currency, e1.after.to_amount, e1.after.to_currency, e1.after.to_account], [-1500, "RUB", 420, "CNY", "Копилка"]);
  await assert.rejects(() => d.updateRecord(100, { to_currency: "RUB" }), /Валюты обмена совпадают/);
  n++;
  console.log("PASS updateRecord: transfer/exchange edit both linked halves, checks");
}

console.log(`ALL ${n} UNIT TESTS PASSED`);
