// High-level wrapper over the drebedengi SOAP API: reference-data cache,
// name resolution, amount/date conversion, record enrichment.

import { DrebedengiClient, DrebedengiError } from "./soap.js";

export const OP = { income: 2, expense: 3, transfer: 4, exchange: 5 };
export const OP_NAME = { 2: "income", 3: "expense", 4: "transfer", 5: "exchange" };

export const PERIODS = {
  custom: 0,
  this_month: 1,
  last_month: 2,
  this_quarter: 3,
  this_year: 4,
  last_year: 5,
  all_time: 6,
  today: 7,
  last_20: 8,
};

// How often (at most) to ask the server whether reference data changed.
const REVISION_CHECK_MS = Number(process.env.DREBEDENGI_REF_CHECK_MS ?? 10 * 60 * 1000);
// Safety net in case revision tracking misses something: full reload at most this often.
const FULL_RELOAD_MS = 6 * 60 * 60 * 1000;
// A name that isn't found triggers a reload of that one list, but not more often than this.
const NOT_FOUND_RELOAD_MS = 60 * 1000;

// Reference lists and the getChangeList object_type_id values that affect them.
const REF_LISTS = {
  places: { method: "getPlaceList", types: [4] },
  categories: { method: "getCategoryList", types: [3] },
  sources: { method: "getSourceList", types: [2] },
  currencies: { method: "getCurrencyList", types: [5] },
  tags: { method: "getTagList", types: [6] },
};

// Editable directory objects: the cached list they live in, the SOAP methods and the
// deleteObject type. The server rejects partial records on update ("Element 'parent_id'
// is not present"), so an update always sends the full object.
export const OBJECT_KINDS = {
  category: { ref: "categories", byId: "categoryById", get: "getCategoryList", set: "setCategoryList", del: "object" },
  source: { ref: "sources", byId: "sourceById", get: "getSourceList", set: "setSourceList", del: "object" },
  account: { ref: "places", byId: "placeById", get: "getPlaceList", set: "setPlaceList", del: "object" },
  tag: { ref: "tags", byId: "tagById", get: "getTagList", set: "setTagList", del: "tag" },
};

const isTrue = (v) => v === true || v === "t" || v === "1" || v === 1 || v === "true";
const toCents = (amount) => Math.round(Number(amount) * 100);
const fromCents = (cents) => Number(cents) / 100;
const toNum = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const asList = (v) => (Array.isArray(v) ? v : v ? Object.values(v) : []);

/** Full update record for a directory object as returned by get*List. */
export function objectUpdatePayload(kind, o) {
  const base = {
    server_id: Number(o.id),
    name: o.name,
    is_hidden: isTrue(o.is_hidden),
    sort: toNum(o.sort) ?? 0,
    parent_id: toNum(o.parent_id) ?? -1,
  };
  if (kind === "category") return { ...base, type: 3, is_for_duty: false, description: o.description ?? "" };
  if (kind === "source") return { ...base, type: 2, is_for_duty: false, description: o.description ?? "" };
  if (kind === "tag") return { ...base, is_family: isTrue(o.is_family) };
  if (kind === "account") {
    return {
      ...base,
      type: 4,
      is_for_duty: isTrue(o.is_for_duty),
      is_autohide: isTrue(o.is_autohide),
      is_credit_card: isTrue(o.is_credit_card),
      icon_id: toNum(o.icon_id) ?? 0,
      description: o.description ?? "",
      // Internal user id of a personal wallet; must survive the update unchanged.
      purse_of_nuid: o.purse_of_nuid ?? null,
    };
  }
  throw new DrebedengiError(`Неизвестный тип объекта ${kind}`);
}

/** Full update record for a savings goal / shopping item as returned by getAccumList. */
export function accumUpdatePayload(a) {
  return {
    server_id: Number(a.id),
    name: a.name,
    sum_need: toNum(a.sum_need) ?? 0, // the server rejects null here
    sum_currency_id: toNum(a.sum_currency_id),
    user_id: toNum(a.user_id),
    place_id: toNum(a.place_id),
    is_family: isTrue(a.is_family),
    created: a.created,
    date_from: a.date_from ?? null,
    date_to: a.date_to ?? null,
    pay_period: toNum(a.pay_period),
    pay_period_sum: toNum(a.pay_period_sum),
    comment: a.comment ?? "",
    priority: toNum(a.priority) ?? 0,
    is_accum: isTrue(a.is_accum),
    order_id: toNum(a.order_id),
  };
}

/** "2012-01-22 00:00:00" or a unix timestamp (both occur in getAccumList) -> "YYYY-MM-DD". */
function accumDate(v) {
  if (v === null || v === undefined || v === "" || v === "0") return undefined;
  const s = String(v);
  if (/^\d+$/.test(s)) return new Date(Number(s) * 1000).toISOString().slice(0, 10);
  return s.slice(0, 10);
}

/** Strip emoji / punctuation and lowercase, for forgiving name matching. */
function norm(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pad(n) {
  return String(n).padStart(2, "0");
}

/** Accepts "YYYY-MM-DD", "YYYY-MM-DD HH:mm[:ss]", ISO; returns "YYYY-MM-DD HH:mm:SS". */
export function toApiDateTime(input) {
  if (!input) {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  const m = String(input)
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) throw new DrebedengiError(`Неверный формат даты "${input}", ожидается YYYY-MM-DD или YYYY-MM-DD HH:mm`);
  const [, y, mo, d, h, mi, s] = m;
  if (h === undefined) {
    // Date only: keep current time if it's today, else noon.
    const now = new Date();
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const time = `${y}-${mo}-${d}` === today ? `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}` : "12:00:00";
    return `${y}-${mo}-${d} ${time}`;
  }
  return `${y}-${mo}-${d} ${h}:${mi}:${s ?? "00"}`;
}

function checkDate(d, field) {
  if (!d) return;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  const t = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (!m || t.getUTCMonth() !== +m[2] - 1 || t.getUTCDate() !== +m[3]) {
    throw new DrebedengiError(`${field}: ожидается существующая дата в формате YYYY-MM-DD, получено "${d}"`);
  }
}

/** Currency code, or its name when the user's currency has no code. */
const curLabel = (c) => c.code || c.name;

let clientIdSeq = 0;
/** client_id must be unique per insert (the server remembers client->server mapping). */
function nextClientId() {
  clientIdSeq = (clientIdSeq + 1) % 1000;
  return Date.now() * 1000 + clientIdSeq;
}

export class Drebedengi {
  constructor(opts) {
    this.client = new DrebedengiClient(opts);
    this.cache = null;
    this.cacheAt = 0; // last revision check
    this.fullAt = 0; // last full reload
    this.listAt = {}; // per-list load time
    this.forced = new Set(); // lists to reload on next ref()
  }

  call(method, args) {
    return this.client.call(method, args);
  }

  /**
   * Make the next ref() re-check the server. With `key` (places/categories/…)
   * that list is reloaded regardless of what the revision says.
   */
  invalidate(key) {
    if (key) this.forced.add(key);
    this.cacheAt = 0;
  }

  /**
   * Reference data (accounts, categories, sources, currencies, tags).
   * Loaded once, then kept in sync via getCurrentRevision + getChangeList, as the
   * service asks: only lists that actually changed are re-downloaded.
   */
  ref() {
    this.refPending ??= this.#loadRef().finally(() => {
      this.refPending = null;
    });
    return this.refPending;
  }

  async #loadRef() {
    const now = Date.now();
    if (this.cache && now - this.cacheAt < REVISION_CHECK_MS) return this.cache;

    const revision = await this.call("getCurrentRevision");
    const all = Object.keys(REF_LISTS);
    let stale = new Set(all);
    if (this.cache && now - this.fullAt < FULL_RELOAD_MS) {
      stale = new Set(this.forced);
      if (String(revision) !== String(this.cache.revision)) {
        const changes = await this.call("getChangeList", [["revision", String(this.cache.revision)]]);
        const types = new Set(
          (Array.isArray(changes) ? changes : Object.values(changes || {})).map((x) => Number(x.object_type_id)),
        );
        for (const k of all) if (REF_LISTS[k].types.some((t) => types.has(t))) stale.add(k);
      }
      if (!stale.size) {
        this.cache.revision = revision;
        this.cacheAt = now;
        return this.cache;
      }
    }

    const c = { ...(this.cache || {}) };
    for (const key of stale) {
      const raw = await this.call(REF_LISTS[key].method);
      c[key] = Array.isArray(raw) ? raw : raw ? Object.values(raw) : [];
      this.listAt[key] = now;
      this.forced.delete(key);
    }
    if (stale.size === all.length) this.fullAt = now;
    const byId = (arr) => new Map(arr.map((o) => [String(o.id), o]));
    c.placeById = byId(c.places);
    c.categoryById = byId(c.categories);
    c.sourceById = byId(c.sources);
    c.currencyById = byId(c.currencies);
    c.tagById = byId(c.tags);
    c.defaultCurrency = c.currencies.find((x) => isTrue(x.is_default)) || c.currencies[0];
    c.revision = revision;
    this.cache = c;
    this.cacheAt = now;
    return c;
  }

  /** Full "Parent / Child" path for tree objects (categories, sources, places, tags). */
  static path(obj, byId) {
    const parts = [];
    let cur = obj;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(cur.name);
      const pid = String(cur.parent_id ?? "-1");
      cur = pid !== "-1" && pid !== "0" ? byId.get(pid) : null;
    }
    return parts.join(" / ");
  }

  /**
   * Resolve a user-supplied id or name against a list. Prefers visible items,
   * exact matches, then unique substring matches.
   */
  resolve(value, items, byId, what) {
    if (value === undefined || value === null || value === "") return null;
    const s = String(value).trim();
    if (/^\d+$/.test(s) && byId.has(s)) return byId.get(s);
    const q = norm(s);
    const candidates = items.map((o) => ({ o, name: norm(o.name), full: norm(Drebedengi.path(o, byId)) }));
    const pick = (list) => {
      const visible = list.filter((x) => !isTrue(x.o.is_hidden));
      return visible.length ? visible : list;
    };
    let hits = pick(candidates.filter((x) => x.name === q || x.full === q));
    if (hits.length !== 1) {
      const sub = pick(candidates.filter((x) => x.name.includes(q) || x.full.includes(q)));
      if (hits.length === 0) hits = sub;
    }
    if (hits.length === 1) return hits[0].o;
    if (hits.length === 0) {
      const e = new DrebedengiError(`${what} "${s}" не найден(а). Используйте соответствующий list-инструмент, чтобы увидеть варианты.`);
      e.notFound = true;
      throw e;
    }
    const opts = hits.slice(0, 15).map((x) => `${x.o.id}: ${Drebedengi.path(x.o, byId)}`).join("; ");
    throw new DrebedengiError(`${what} "${s}" — неоднозначно, подходят: ${opts}. Укажите id.`);
  }

  /** Resolve against cached data; if not found, re-check the server revision once (cheap) and retry. */
  async #resolveFresh(key, fn) {
    try {
      return fn(await this.ref());
    } catch (e) {
      if (!e.notFound || Date.now() - (this.listAt[key] || 0) < NOT_FOUND_RELOAD_MS) throw e;
      this.invalidate(key);
      return fn(await this.ref());
    }
  }

  /** Ordinary accounts win; debt accounts ("Сергей", "Ozon банк") are tried when nothing else matches. */
  resolvePlace(v) {
    return this.#resolveFresh("places", (r) => {
      try {
        return this.resolve(v, r.places.filter((p) => !isTrue(p.is_for_duty)), r.placeById, "Счёт/место хранения");
      } catch (e) {
        if (!e.notFound) throw e;
        try {
          return this.resolve(v, r.places.filter((p) => isTrue(p.is_for_duty)), r.placeById, "Долговой счёт");
        } catch (e2) {
          throw e2.notFound ? e : e2;
        }
      }
    });
  }
  resolveCategory(v) {
    return this.#resolveFresh("categories", (r) => this.resolve(v, r.categories, r.categoryById, "Категория расходов"));
  }
  resolveSource(v) {
    return this.#resolveFresh("sources", (r) => this.resolve(v, r.sources, r.sourceById, "Источник дохода"));
  }
  resolveTag(v) {
    return this.#resolveFresh("tags", (r) => this.resolve(v, r.tags, r.tagById, "Тег"));
  }
  resolveCurrency(v) {
    return this.#resolveFresh("currencies", (r) => {
      if (v === undefined || v === null || v === "") return r.defaultCurrency;
      const s = String(v).trim();
      const byCode = r.currencies.find((c) => c.code && String(c.code).toUpperCase() === s.toUpperCase());
      if (byCode) return byCode;
      return this.resolve(s, r.currencies, r.currencyById, "Валюта");
    });
  }

  currencyLabel(r, id) {
    const c = r.currencyById.get(String(id));
    return c ? curLabel(c) : String(id);
  }

  // ---------------------------------------------------------------- reads

  async balance({ date, withAccum = false, withDuty = false, includeHidden = false } = {}) {
    checkDate(date, "date");
    const r = await this.ref();
    const params = { is_with_accum: withAccum, is_with_duty: withDuty };
    if (date) params.restDate = date;
    const rows = (await this.call("getBalance", [["params", params]])) || [];
    // getBalance returns one row per (place, currency); group them per place and
    // keep debts (places auto-created for "duty" records) in a separate list.
    const groups = new Map();
    for (const b of Array.isArray(rows) ? rows : Object.values(rows)) {
      const place = r.placeById.get(String(b.place_id));
      // A hidden account is skipped only while it is empty: money or a debt sitting on a
      // hidden account must still show up, otherwise the totals are silently wrong.
      const hidden = Boolean(place && isTrue(place.is_hidden));
      if (!includeHidden && hidden && Number(b.sum) === 0) continue;
      const id = Number(b.place_id);
      if (!groups.has(id)) {
        groups.set(id, {
          account_id: id,
          account: place ? Drebedengi.path(place, r.placeById) : b.place_name,
          hidden: hidden || undefined,
          balances: {},
          is_credit_card: isTrue(b.is_credit_card) || undefined,
          debt: isTrue(b.is_for_duty),
        });
      }
      const cur = this.currencyLabel(r, b.currency_id);
      const g = groups.get(id);
      g.balances[cur] = Math.round(((g.balances[cur] || 0) + fromCents(b.sum)) * 100) / 100;
    }
    const sum = (list) => {
      const t = {};
      for (const g of list) for (const [cur, v] of Object.entries(g.balances)) t[cur] = Math.round(((t[cur] || 0) + v) * 100) / 100;
      return t;
    };
    const strip = ({ debt, ...g }) => g;
    const accounts = [...groups.values()].filter((g) => !g.debt);
    const debts = [...groups.values()].filter((g) => g.debt);
    return {
      date: date || "сейчас",
      accounts: accounts.map(strip),
      totals_by_currency: sum(accounts),
      debts: debts.map(strip),
      debts_total_by_currency: sum(debts),
      note: "Долги: положительный остаток — должны вам, отрицательный — должны вы.",
    };
  }

  buildFilter({ period = "this_month", dateFrom, dateTo, relativeDate, type = "all", accounts, categories, tags, currency }, r) {
    const p = {};
    if (dateFrom || dateTo) {
      checkDate(dateFrom, "date_from");
      checkDate(dateTo, "date_to");
      p.r_period = 0;
      p.period_from = dateFrom || "2000-01-01";
      p.period_to = dateTo || toApiDateTime().slice(0, 10);
    } else {
      if (!(period in PERIODS)) throw new DrebedengiError(`Неизвестный период ${period}`);
      p.r_period = PERIODS[period];
    }
    if (relativeDate) {
      checkDate(relativeDate, "relative_date");
      p.relative_date = relativeDate;
    }
    p.r_what = { income: 2, expense: 3, transfer: 4, exchange: 5, all: 6 }[type] ?? 6;
    return p;
  }

  async applyListFilters(p, { accounts, categories, tags }) {
    if (accounts?.length) {
      p.r_is_place = 1;
      p.r_place = await Promise.all(accounts.map(async (a) => Number((await this.resolvePlace(a)).id)));
    }
    if (categories?.length) {
      p.r_is_category = 1;
      // r_category applies to both expense categories and income sources.
      p.r_category = await Promise.all(
        categories.map(async (c) => {
          try {
            return Number((await this.resolveCategory(c)).id);
          } catch (e) {
            try {
              return Number((await this.resolveSource(c)).id);
            } catch {
              throw e;
            }
          }
        }),
      );
    }
    if (tags?.length) {
      p.r_is_tag = 1;
      p.r_tag = await Promise.all(tags.map(async (t) => Number((await this.resolveTag(t)).id)));
    }
  }

  enrich(rec, r) {
    const type = Number(rec.operation_type);
    const place = r.placeById.get(String(rec.place_id));
    const objId = String(rec.budget_object_id);
    let target;
    if (type === OP.expense) target = r.categoryById.get(objId);
    else if (type === OP.income) target = r.sourceById.get(objId);
    else target = r.placeById.get(objId);
    const targetName = target
      ? Drebedengi.path(target, type === OP.expense ? r.categoryById : type === OP.income ? r.sourceById : r.placeById)
      : objId;
    const row = {
      id: Number(rec.id),
      date: rec.operation_date,
      type: OP_NAME[type] || String(type),
      amount: fromCents(rec.sum),
      currency: this.currencyLabel(r, rec.currency_id),
      account: place ? Drebedengi.path(place, r.placeById) : String(rec.place_id),
    };
    if (type === OP.expense) row.category = targetName;
    else if (type === OP.income) row.source = targetName;
    else if (type === OP.transfer) row[Number(rec.sum) < 0 ? "to_account" : "from_account"] = targetName;
    else if (type === OP.exchange) row.counter_account = targetName;
    if (rec.server_move_id) row.paired_id = Number(rec.server_move_id);
    if (rec.server_change_id) row.paired_id = Number(rec.server_change_id);
    if (rec.comment) row.comment = rec.comment;
    if (rec.group_id) row.receipt_group_id = Number(rec.group_id);
    return row;
  }

  /**
   * Merge the two enriched halves of a transfer/exchange into one row: the outgoing (negative)
   * half is the base, the incoming half's amount/currency/account become to_amount / to_currency /
   * to_account. Mutates and returns the base row; `dropped` is the id of the absorbed half.
   */
  static mergePair(a, b) {
    const [out, inc] = a.amount < 0 ? [a, b] : [b, a];
    out.to_amount = inc.amount;
    out.to_currency = inc.currency;
    out.to_account = inc.account;
    if (out.type === "exchange") delete out.counter_account;
    if (!out.comment && inc.comment) out.comment = inc.comment;
    return { row: out, dropped: inc.id };
  }

  async transactions(opts = {}) {
    const r = await this.ref();
    const p = { is_report: false, r_how: 1, ...this.buildFilter(opts, r) };
    await this.applyListFilters(p, opts);
    const raw = await this.call("getRecordList", [["params", p]]);
    let rows = (Array.isArray(raw) ? raw : Object.values(raw || {})).map((x) => this.enrich(x, r));
    // A transfer/exchange comes back as two halves. Merge them into one row: the outgoing
    // (negative) half is the base, the incoming half's amount/currency/account are attached
    // as to_amount / to_currency / to_account, so neither side is lost.
    // With an account filter only the matching half may be present; it is kept as is.
    {
      const byId = new Map(rows.map((x) => [x.id, x]));
      const drop = new Set();
      for (const x of rows) {
        if (!x.paired_id || drop.has(x.id)) continue;
        const twin = byId.get(x.paired_id);
        if (!twin || drop.has(twin.id)) continue;
        drop.add(Drebedengi.mergePair(x, twin).dropped);
      }
      rows = rows.filter((x) => !drop.has(x.id));
    }
    if (opts.search) {
      const q = norm(opts.search);
      rows = rows.filter((x) => norm([x.comment, x.category, x.source, x.account, x.to_account, x.from_account].join(" ")).includes(q));
    }
    if (opts.minAmount !== undefined) rows = rows.filter((x) => Math.abs(x.amount) >= opts.minAmount);
    if (opts.maxAmount !== undefined) rows = rows.filter((x) => Math.abs(x.amount) <= opts.maxAmount);
    rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
    const total = rows.length;
    const limit = opts.limit ?? 100;
    const sums = {};
    for (const x of rows) {
      if (x.type !== "expense" && x.type !== "income") continue;
      const k = `${x.type}_${x.currency}`;
      sums[k] = Math.round(((sums[k] || 0) + x.amount) * 100) / 100;
    }
    return { total, shown: Math.min(total, limit), sums, transactions: rows.slice(0, limit) };
  }

  async getById(ids) {
    const r = await this.ref();
    const raw = await this.call("getRecordList", [
      ["params", { is_report: false, r_how: 1, r_what: 6, r_period: 6 }],
      ["idList", ids.map(Number)],
    ]);
    return { r, raw: Array.isArray(raw) ? raw : Object.values(raw || {}) };
  }

  async report(opts = {}) {
    const r = await this.ref();
    const groupBy = opts.groupBy || (opts.type === "income" ? "source" : "category");
    const type = groupBy === "source" ? "income" : "expense";
    const p = { is_report: true, ...this.buildFilter({ ...opts, type }, r) };
    p.r_how = groupBy === "source" ? 2 : 3;
    p.r_middle = { none: 0, month: 2592000, week: 604800, day: 86400 }[opts.average || "none"];
    if (opts.currency) p.r_currency = Number((await this.resolveCurrency(opts.currency)).id);
    await this.applyListFilters(p, opts);
    const raw = (await this.call("getRecordList", [["params", p]])) || [];
    const rows = (Array.isArray(raw) ? raw : Object.values(raw)).map((x) => {
      const map = groupBy === "source" ? r.sourceById : r.categoryById;
      const obj = map.get(String(x.budget_object_id));
      return {
        id: Number(x.budget_object_id),
        name: obj ? Drebedengi.path(obj, map) : x.name,
        amount: Math.round(fromCents(x.difference) * 100) / 100,
        currency: this.currencyLabel(r, x.currency_id),
        is_leaf: isTrue(x.nochild),
        parent_id: Number(x.parent_id),
      };
    });
    const totals = {};
    for (const x of rows) {
      if (x.parent_id !== -1) continue; // top-level rows already include children
      totals[x.currency] = Math.round(((totals[x.currency] || 0) + x.amount) * 100) / 100;
    }
    return { group_by: groupBy, average: opts.average || "none", totals_by_currency: totals, rows };
  }

  // --------------------------------------------------------------- writes

  async setRecords(list) {
    const res = await this.call("setRecordList", [["list", list]]);
    const arr = Array.isArray(res) ? res : Object.values(res || {});
    const wanted = new Set(list.map((x) => x.client_id ?? x.server_id).map(String));
    const mine = arr.filter((x) => wanted.has(String(x.client_id ?? x.server_id)));
    if (mine.length < list.length) {
      throw new DrebedengiError(`Сервер не подтвердил запись (${mine.length} из ${list.length}): ${JSON.stringify(arr).slice(0, 300)}`);
    }
    const bad = mine.filter((x) => x.status && !["inserted", "updated"].includes(String(x.status)));
    if (bad.length) throw new DrebedengiError(`Сервер отклонил запись: ${JSON.stringify(bad)}`);
    return mine.map((x) => ({ id: Number(x.server_id), status: x.status, client_id: x.client_id }));
  }

  async addSimple(kind, { amount, target, account, date, comment, currency }) {
    if (!(Number(amount) > 0)) throw new DrebedengiError("amount должен быть положительным числом");
    const place = await this.resolvePlace(account);
    const obj = kind === OP.expense ? await this.resolveCategory(target) : await this.resolveSource(target);
    const cur = await this.resolveCurrency(currency);
    const cents = toCents(amount);
    const rec = {
      client_id: nextClientId(),
      place_id: Number(place.id),
      budget_object_id: Number(obj.id),
      sum: kind === OP.expense ? -cents : cents,
      operation_date: toApiDateTime(date),
      comment: comment || "",
      currency_id: Number(cur.id),
      operation_type: kind,
      is_duty: false,
    };
    const [res] = await this.setRecords([rec]);
    // Build the confirmation locally instead of re-reading it (fewer requests).
    return this.enrich({ ...rec, id: res.id }, await this.ref());
  }

  /**
   * Several expenses (or incomes) from one receipt: one account, date and currency, each item with
   * its own category and amount, all sharing one group_id so the web and app show them as one receipt.
   */
  async addReceipt(kind, { items, account, date, comment, currency }) {
    if (!Array.isArray(items) || items.length < 2) throw new DrebedengiError("В чеке должно быть хотя бы две позиции");
    const place = await this.resolvePlace(account);
    const cur = await this.resolveCurrency(currency);
    const when = toApiDateTime(date);
    const groupId = nextClientId();
    const recs = [];
    for (const it of items) {
      if (!(Number(it.amount) > 0)) throw new DrebedengiError("amount каждой позиции должен быть положительным числом");
      const obj = kind === OP.expense ? await this.resolveCategory(it.category) : await this.resolveSource(it.category);
      const cents = toCents(it.amount);
      recs.push({
        client_id: nextClientId(),
        place_id: Number(place.id),
        budget_object_id: Number(obj.id),
        sum: kind === OP.expense ? -cents : cents,
        operation_date: when,
        comment: it.comment ?? comment ?? "",
        currency_id: Number(cur.id),
        operation_type: kind,
        is_duty: false,
        group_id: groupId,
      });
    }
    const res = await this.setRecords(recs);
    const byClient = new Map(res.map((x) => [String(x.client_id), x.id]));
    const r = await this.ref();
    const rows = recs.map((x) => this.enrich({ ...x, id: byClient.get(String(x.client_id)) }, r));
    const total = Math.round(rows.reduce((a, x) => a + x.amount, 0) * 100) / 100;
    return { receipt_group_id: groupId, account: rows[0].account, date: when, currency: curLabel(cur), total, items: rows };
  }

  async addTransfer({ amount, fromAccount, toAccount, date, comment, currency }) {
    if (!(Number(amount) > 0)) throw new DrebedengiError("amount должен быть положительным числом");
    const from = await this.resolvePlace(fromAccount);
    const to = await this.resolvePlace(toAccount);
    if (from.id === to.id) throw new DrebedengiError("Счета перевода совпадают");
    const cur = await this.resolveCurrency(currency);
    const cents = toCents(amount);
    const when = toApiDateTime(date);
    const id1 = nextClientId();
    const base = { operation_date: when, comment: comment || "", currency_id: Number(cur.id), operation_type: OP.transfer, is_duty: false };
    const res = await this.setRecords([
      { ...base, client_id: id1, place_id: Number(from.id), budget_object_id: Number(to.id), sum: -cents },
      { ...base, client_id: nextClientId(), client_move_id: id1, place_id: Number(to.id), budget_object_id: Number(from.id), sum: cents },
    ]);
    return { ids: res.map((x) => x.id), from: from.name, to: to.name, amount: Number(amount), currency: curLabel(cur), date: when };
  }

  async addExchange({ fromAmount, fromCurrency, toAmount, toCurrency, account, toAccount, date, comment }) {
    if (!(Number(fromAmount) > 0) || !(Number(toAmount) > 0)) throw new DrebedengiError("Суммы должны быть положительными");
    const from = await this.resolvePlace(account);
    const to = toAccount ? await this.resolvePlace(toAccount) : from;
    const c1 = await this.resolveCurrency(fromCurrency);
    const c2 = await this.resolveCurrency(toCurrency);
    if (c1.id === c2.id) throw new DrebedengiError("Валюты обмена совпадают");
    const when = toApiDateTime(date);
    const id1 = nextClientId();
    const base = { operation_date: when, comment: comment || "", operation_type: OP.exchange, is_duty: false };
    const res = await this.setRecords([
      { ...base, client_id: id1, place_id: Number(from.id), budget_object_id: Number(to.id), sum: -toCents(fromAmount), currency_id: Number(c1.id) },
      {
        ...base,
        client_id: nextClientId(),
        client_change_id: id1,
        place_id: Number(to.id),
        budget_object_id: Number(from.id),
        sum: toCents(toAmount),
        currency_id: Number(c2.id),
      },
    ]);
    return { ids: res.map((x) => x.id), sold: `${fromAmount} ${curLabel(c1)}`, bought: `${toAmount} ${curLabel(c2)}`, account: from.name, to_account: to.name, date: when };
  }

  async updateRecord(id, changes) {
    const { r, raw } = await this.getById([id]);
    const rec = raw.find((x) => Number(x.id) === Number(id));
    if (!rec) throw new DrebedengiError(`Операция ${id} не найдена`);
    const type = Number(rec.operation_type);
    if (type === OP.transfer || type === OP.exchange) return this.updatePair(rec, changes);
    for (const k of ["to_account", "to_amount", "to_currency"]) {
      if (changes[k] !== undefined) throw new DrebedengiError(`${k} меняется только у перевода или обмена валюты`);
    }
    const out = {
      server_id: Number(rec.id),
      place_id: Number(rec.place_id),
      budget_object_id: Number(rec.budget_object_id),
      sum: Number(rec.sum),
      operation_date: rec.operation_date,
      comment: rec.comment || "",
      currency_id: Number(rec.currency_id),
      operation_type: type,
      is_duty: isTrue(rec.is_duty),
    };
    // Keep the record inside its receipt group.
    if (rec.group_id) out.group_id = Number(rec.group_id);
    if (changes.amount !== undefined) {
      if (!(Number(changes.amount) > 0)) throw new DrebedengiError("amount должен быть положительным числом");
      out.sum = type === OP.expense ? -toCents(changes.amount) : toCents(changes.amount);
    }
    if (changes.account !== undefined) out.place_id = Number((await this.resolvePlace(changes.account)).id);
    if (changes.category !== undefined) {
      out.budget_object_id = Number(
        (type === OP.expense ? await this.resolveCategory(changes.category) : await this.resolveSource(changes.category)).id,
      );
    }
    if (changes.date !== undefined) out.operation_date = toApiDateTime(changes.date);
    if (changes.comment !== undefined) out.comment = changes.comment;
    if (changes.currency !== undefined) out.currency_id = Number((await this.resolveCurrency(changes.currency)).id);
    await this.setRecords([out]);
    return { before: this.enrich(rec, r), after: this.enrich({ ...rec, ...out, id: rec.id }, await this.ref()) };
  }

  /** Edit a transfer or currency exchange: both halves are rewritten together, linked to each other. */
  async updatePair(rec, changes) {
    const type = Number(rec.operation_type);
    const link = type === OP.transfer ? "server_move_id" : "server_change_id";
    const twinId = Number(rec[link]);
    if (!twinId) throw new DrebedengiError(`У операции ${rec.id} не найдена вторая половина`);
    const { r, raw } = await this.getById([Number(rec.id), twinId]);
    const twin = raw.find((x) => Number(x.id) === twinId);
    if (!twin) throw new DrebedengiError(`Вторая половина операции ${rec.id} (${twinId}) не найдена`);
    const [out, inc] = Number(rec.sum) < 0 ? [rec, twin] : [twin, rec];
    if (changes.category !== undefined) throw new DrebedengiError("У перевода и обмена нет категории; меняйте account / to_account");
    if (type === OP.transfer && (changes.to_amount !== undefined || changes.to_currency !== undefined)) {
      throw new DrebedengiError("to_amount и to_currency — только для обмена валюты; у перевода меняйте amount и currency");
    }
    const half = (x, other) => ({
      server_id: Number(x.id),
      [link]: Number(other.id),
      place_id: Number(x.place_id),
      budget_object_id: Number(x.budget_object_id),
      sum: Number(x.sum),
      operation_date: x.operation_date,
      comment: x.comment || "",
      currency_id: Number(x.currency_id),
      operation_type: type,
      is_duty: isTrue(x.is_duty),
    });
    const o = half(out, inc);
    const i = half(inc, out);
    const positive = (v, k) => {
      if (!(Number(v) > 0)) throw new DrebedengiError(`${k} должен быть положительным числом`);
      return toCents(v);
    };
    if (changes.account !== undefined) o.place_id = i.budget_object_id = Number((await this.resolvePlace(changes.account)).id);
    if (changes.to_account !== undefined) i.place_id = o.budget_object_id = Number((await this.resolvePlace(changes.to_account)).id);
    if (changes.date !== undefined) o.operation_date = i.operation_date = toApiDateTime(changes.date);
    if (changes.comment !== undefined) o.comment = i.comment = changes.comment;
    if (type === OP.transfer) {
      if (changes.amount !== undefined) {
        const cents = positive(changes.amount, "amount");
        o.sum = -cents;
        i.sum = cents;
      }
      if (changes.currency !== undefined) o.currency_id = i.currency_id = Number((await this.resolveCurrency(changes.currency)).id);
      if (o.place_id === i.place_id) throw new DrebedengiError("Счета перевода совпадают");
    } else {
      if (changes.amount !== undefined) o.sum = -positive(changes.amount, "amount");
      if (changes.to_amount !== undefined) i.sum = positive(changes.to_amount, "to_amount");
      if (changes.currency !== undefined) o.currency_id = Number((await this.resolveCurrency(changes.currency)).id);
      if (changes.to_currency !== undefined) i.currency_id = Number((await this.resolveCurrency(changes.to_currency)).id);
      if (o.currency_id === i.currency_id) throw new DrebedengiError("Валюты обмена совпадают");
    }
    await this.setRecords([o, i]);
    const view = (a, b, ref) => Drebedengi.mergePair(this.enrich(a, ref), this.enrich(b, ref)).row;
    const after = await this.ref();
    return {
      before: view(out, inc, r),
      after: view({ ...out, ...o, id: out.id }, { ...inc, ...i, id: inc.id }, after),
    };
  }

  async deleteRecord(id) {
    const { r, raw } = await this.getById([id]);
    const rec = raw.find((x) => Number(x.id) === Number(id));
    if (!rec) throw new DrebedengiError(`Операция ${id} не найдена`);
    const type = OP_NAME[Number(rec.operation_type)];
    const apiType = { expense: "waste", income: "income", transfer: "move", exchange: "change" }[type];
    await this.call("deleteObject", [["id", Number(id)], ["type", apiType]]);
    return { deleted: this.enrich(rec, r) };
  }

  async createObject(kind, { name, parent, description }) {
    // "debt" is a debt account (a person or a bank you owe / who owes you): a place with is_for_duty.
    const debt = kind === "debt";
    if (debt) kind = "account";
    const method = { category: "setCategoryList", source: "setSourceList", account: "setPlaceList", tag: "setTagList" }[kind];
    if (!method) throw new DrebedengiError(`Неизвестный тип объекта ${kind}`);
    // Required fields per object type (the server rejects records without them).
    const rec = { client_id: nextClientId(), name, is_hidden: false, sort: 0 };
    if (kind === "category") Object.assign(rec, { type: 3, is_for_duty: false });
    if (kind === "source") Object.assign(rec, { type: 2, is_for_duty: false });
    if (kind === "account") Object.assign(rec, { type: 4, is_for_duty: debt, is_autohide: false, icon_id: 0 });
    if (kind === "tag") rec.is_family = true;
    if (parent) {
      const p =
        kind === "category"
          ? await this.resolveCategory(parent)
          : kind === "source"
            ? await this.resolveSource(parent)
            : kind === "tag"
              ? await this.resolveTag(parent)
              : await this.resolvePlace(parent);
      rec.parent_id = Number(p.id);
    } else if (kind !== "account") {
      rec.parent_id = -1;
    }
    if (description && kind !== "tag") rec.description = description;
    const res = await this.call(method, [["list", [rec]]]);
    this.invalidate({ category: "categories", source: "sources", account: "places", tag: "tags" }[kind]);
    const arr = Array.isArray(res) ? res : Object.values(res || {});
    const mine = arr.find((x) => String(x.client_id) === String(rec.client_id)) || arr[0];
    if (!mine?.server_id) throw new DrebedengiError(`Сервер не создал объект: ${JSON.stringify(arr)}`);
    return { id: Number(mine.server_id), kind: debt ? "debt" : kind, name, status: mine.status, parent_id: rec.parent_id };
  }

  // ------------------------------------------------- directory management

  /** Resolve a category / source / account (incl. debt accounts) / tag by id or name. */
  resolveObject(kind, v) {
    if (kind === "category") return this.resolveCategory(v);
    if (kind === "source") return this.resolveSource(v);
    if (kind === "account") return this.resolvePlace(v);
    if (kind === "tag") return this.resolveTag(v);
    throw new DrebedengiError(`Неизвестный тип объекта ${kind}`);
  }

  /**
   * Rename, move (parent), hide/unhide or re-describe a directory object.
   * The object is re-read from the server first, so an edit made elsewhere since the
   * cache was loaded is not overwritten with stale fields.
   */
  async updateObject(kind, target, { name, parent, hidden, description } = {}) {
    const k = OBJECT_KINDS[kind];
    if (!k) throw new DrebedengiError(`Неизвестный тип объекта ${kind}`);
    if ([name, parent, hidden, description].every((x) => x === undefined)) {
      throw new DrebedengiError("Нечего менять: укажите name, parent, hidden или description");
    }
    if (description !== undefined && kind === "tag") throw new DrebedengiError("У тегов нет описания");
    if (name !== undefined && !String(name).trim()) throw new DrebedengiError("name не может быть пустым");
    const obj = await this.resolveObject(kind, target);
    const [fresh] = asList(await this.call(k.get, [["idList", [Number(obj.id)]]]));
    if (!fresh) throw new DrebedengiError(`Объект ${obj.id} не найден на сервере`);
    const out = objectUpdatePayload(kind, fresh);
    if (name !== undefined) out.name = String(name).trim();
    if (hidden !== undefined) out.is_hidden = Boolean(hidden);
    if (description !== undefined) out.description = String(description);
    if (parent !== undefined) {
      const root = parent === null || ["", "-", "-1", "0", "root", "корень"].includes(String(parent).trim().toLowerCase());
      if (root) out.parent_id = -1;
      else {
        const p = await this.resolveObject(kind, parent);
        const byId = (await this.ref())[k.byId];
        // Refuse to make an object its own ancestor: the tree would become a loop.
        for (let cur = p, seen = new Set(); cur && !seen.has(String(cur.id)); cur = byId.get(String(cur.parent_id))) {
          seen.add(String(cur.id));
          if (String(cur.id) === String(fresh.id)) {
            throw new DrebedengiError("Нельзя перенести объект внутрь самого себя или своего потомка");
          }
        }
        out.parent_id = Number(p.id);
      }
    }
    const byId = (await this.ref())[k.byId];
    const res = asList(await this.call(k.set, [["list", [out]]]));
    const mine = res.find((x) => String(x.server_id) === String(out.server_id));
    if (!mine || String(mine.status) !== "updated") {
      throw new DrebedengiError(`Сервер не подтвердил изменение: ${JSON.stringify(res).slice(0, 300)}`);
    }
    // Reloaded lazily on the next read; the confirmation is built locally (fewer requests).
    this.invalidate(k.ref);
    const updated = { ...fresh, name: out.name, parent_id: String(out.parent_id), is_hidden: out.is_hidden ? "t" : "f" };
    return {
      kind,
      id: Number(fresh.id),
      before: { name: Drebedengi.path(fresh, byId), hidden: isTrue(fresh.is_hidden) },
      after: { name: Drebedengi.path(updated, byId), hidden: out.is_hidden },
    };
  }

  /** Delete a directory object. The server refuses while operations or children still refer to it. */
  async deleteObject(kind, target) {
    const k = OBJECT_KINDS[kind];
    if (!k) throw new DrebedengiError(`Неизвестный тип объекта ${kind}`);
    const obj = await this.resolveObject(kind, target);
    const r = await this.ref();
    const name = Drebedengi.path(obj, r[k.byId]);
    try {
      await this.call("deleteObject", [["id", Number(obj.id)], ["type", k.del]]);
    } catch (e) {
      // The server answers with a raw foreign-key error from PostgreSQL.
      if (/constraint|foreign key/i.test(e.message)) {
        throw new DrebedengiError(
          `«${name}» нельзя удалить: на него ссылаются операции, вложенные объекты или накопления. ` +
            "Перенесите их или скройте объект (update_object с hidden=true).",
        );
      }
      throw e;
    }
    this.invalidate(k.ref);
    return { deleted: { kind, id: Number(obj.id), name } };
  }

  // ---------------------------------------------- savings and shopping lists

  /** Internal id of the logged-in user (needed for new savings items). */
  async userId() {
    this.uid ??= await this.call("getUserIdByLogin", [["login", this.client.login]]);
    return this.uid;
  }

  savingsRow(a, r, orderName) {
    const goal = isTrue(a.is_accum);
    const amount = toNum(a.sum_need);
    const row = {
      id: Number(a.id),
      name: a.name,
      [goal ? "target_amount" : "price"]: amount ? fromCents(amount) : undefined,
      currency: a.sum_currency_id ? this.currencyLabel(r, a.sum_currency_id) : undefined,
      comment: a.comment || undefined,
      shared: isTrue(a.is_family),
    };
    if (goal) {
      const place = a.place_id ? r.placeById.get(String(a.place_id)) : null;
      Object.assign(row, {
        account: place ? Drebedengi.path(place, r.placeById) : undefined,
        date_from: accumDate(a.date_from),
        date_to: accumDate(a.date_to),
        pay_period_days: toNum(a.pay_period) || undefined,
        pay_period_amount: toNum(a.pay_period_sum) ? fromCents(a.pay_period_sum) : undefined,
      });
    } else {
      row.list_id = toNum(a.order_id);
      if (orderName) row.list = orderName;
    }
    return row;
  }

  /** Savings goals and shopping lists with their items. */
  async savings() {
    const r = await this.ref();
    const accums = asList(await this.call("getAccumList"));
    const orders = asList(await this.call("getOrderList"));
    const lists = new Map(
      orders.map((o) => [String(o.id), { id: Number(o.id), name: o.name, shared: isTrue(o.is_family), items: [] }]),
    );
    const goals = [];
    for (const a of accums) {
      if (isTrue(a.is_accum)) {
        goals.push(this.savingsRow(a, r));
        continue;
      }
      const key = String(a.order_id);
      if (!lists.has(key)) lists.set(key, { id: Number(a.order_id), name: `Список ${a.order_id}`, items: [] });
      const { list_id, ...item } = this.savingsRow(a, r);
      lists.get(key).items.push(item);
    }
    return { goals, shopping_lists: [...lists.values()] };
  }

  async #accum(id) {
    const [a] = asList(await this.call("getAccumList", [["idList", [Number(id)]]]));
    if (!a) throw new DrebedengiError(`Накопление / покупка ${id} не найдена`);
    return a;
  }

  #resolveOrder(orders, list) {
    if (list === undefined || list === null || list === "") {
      if (orders.length === 1) return orders[0];
      if (!orders.length) throw new DrebedengiError("Нет ни одного списка покупок. Создайте список в веб-версии: через API это сделать нельзя.");
      throw new DrebedengiError(`Укажите список (list): ${orders.map((o) => `${o.id}: ${o.name}`).join("; ")}`);
    }
    const s = String(list).trim();
    const hits = orders.filter((o) => String(o.id) === s || norm(o.name) === norm(s));
    const sub = hits.length ? hits : orders.filter((o) => norm(o.name).includes(norm(s)));
    if (sub.length === 1) return sub[0];
    const opts = orders.map((o) => `${o.id}: ${o.name}`).join("; ");
    throw new DrebedengiError(`Список покупок "${s}" ${sub.length ? "неоднозначен" : "не найден"}. Есть: ${opts}`);
  }

  /** Add an item to a shopping list (lists themselves can only be created on the website). */
  async addShoppingItem({ name, list, price, currency, comment }) {
    if (!String(name ?? "").trim()) throw new DrebedengiError("name не может быть пустым");
    if (price !== undefined && !(Number(price) >= 0)) throw new DrebedengiError("price должен быть неотрицательным числом");
    const r = await this.ref();
    const order = this.#resolveOrder(asList(await this.call("getOrderList")), list);
    const cur = await this.resolveCurrency(currency);
    const rec = {
      client_id: nextClientId(),
      name: String(name).trim(),
      sum_need: price === undefined ? 0 : toCents(price),
      sum_currency_id: Number(cur.id),
      user_id: Number(await this.userId()),
      place_id: null,
      is_family: isTrue(order.is_family),
      created: toApiDateTime(),
      date_from: null,
      date_to: null,
      pay_period: null,
      pay_period_sum: null,
      comment: comment || "",
      priority: 0,
      is_accum: false,
      order_id: Number(order.id),
    };
    const res = asList(await this.call("setAccumList", [["list", [rec]]]));
    const mine = res.find((x) => String(x.client_id) === String(rec.client_id));
    if (!mine?.server_id) throw new DrebedengiError(`Сервер не добавил покупку: ${JSON.stringify(res).slice(0, 300)}`);
    return this.savingsRow({ ...rec, id: mine.server_id, is_family: rec.is_family ? "t" : "f" }, r, order.name);
  }

  /** Change a savings goal or shopping item: name, amount (target or price), comment, list. */
  async updateSavingsItem(id, { name, amount, comment, currency, list } = {}) {
    if ([name, amount, comment, currency, list].every((x) => x === undefined)) {
      throw new DrebedengiError("Нечего менять: укажите name, amount, comment, currency или list");
    }
    const before = await this.#accum(id);
    const out = accumUpdatePayload(before);
    if (name !== undefined) {
      if (!String(name).trim()) throw new DrebedengiError("name не может быть пустым");
      out.name = String(name).trim();
    }
    if (amount !== undefined) {
      if (!(Number(amount) >= 0)) throw new DrebedengiError("amount должен быть неотрицательным числом");
      out.sum_need = toCents(amount);
    }
    if (comment !== undefined) out.comment = String(comment);
    if (currency !== undefined) out.sum_currency_id = Number((await this.resolveCurrency(currency)).id);
    let orderName;
    if (list !== undefined) {
      if (out.is_accum) throw new DrebedengiError("list применим только к покупкам, не к целям накоплений");
      const order = this.#resolveOrder(asList(await this.call("getOrderList")), list);
      out.order_id = Number(order.id);
      orderName = order.name;
    }
    const res = asList(await this.call("setAccumList", [["list", [out]]]));
    const mine = res.find((x) => String(x.server_id) === String(out.server_id));
    if (!mine || String(mine.status) !== "updated") {
      throw new DrebedengiError(`Сервер не подтвердил изменение: ${JSON.stringify(res).slice(0, 300)}`);
    }
    const r = await this.ref();
    const after = { ...before, ...out, id: before.id, is_accum: out.is_accum ? "t" : "f", is_family: out.is_family ? "t" : "f" };
    return { before: this.savingsRow(before, r), after: this.savingsRow(after, r, orderName) };
  }

  async deleteSavingsItem(id) {
    const a = await this.#accum(id);
    await this.call("deleteObject", [["id", Number(id)], ["type", "accum"]]);
    return { deleted: this.savingsRow(a, await this.ref()) };
  }

  // --------------------------------------------- bank SMS / push parsing

  /** One parseTextData result as a readable row (null = text not recognised). */
  parsedRow(p, text, index, r) {
    const short = String(text).length > 120 ? `${String(text).slice(0, 117)}...` : String(text);
    if (!p || typeof p !== "object") return { index, text: short, recognized: false };
    const type = Number(p.type);
    const place = p.place_from_id ? r.placeById.get(String(p.place_from_id)) : null;
    const to = p.place_to_id ? r.placeById.get(String(p.place_to_id)) : null;
    const row = {
      index,
      text: short,
      recognized: true,
      type: OP_NAME[type] || String(type),
      amount: fromCents(p.sum),
      currency: this.currencyLabel(r, p.cur),
      date: p.date,
      date_from_text: !isTrue(p.is_defaultdate),
      account_id: place ? Number(place.id) : undefined,
      account: place ? Drebedengi.path(place, r.placeById) : undefined,
      card: p.acc || undefined,
      balance_after: p.bal !== undefined && p.bal !== "" && p.bal !== null ? fromCents(p.bal) : undefined,
      comment: p.comment || undefined,
    };
    if (p.cat_id && type === OP.expense) {
      const c = r.categoryById.get(String(p.cat_id));
      row.category_id = Number(p.cat_id);
      row.category = c ? Drebedengi.path(c, r.categoryById) : String(p.cat_id);
    } else if (p.cat_id && type === OP.income) {
      const s = r.sourceById.get(String(p.cat_id));
      row.source_id = Number(p.cat_id);
      row.source = s ? Drebedengi.path(s, r.sourceById) : String(p.cat_id);
    }
    if (to) {
      row.to_account_id = Number(to.id);
      row.to_account = Drebedengi.path(to, r.placeById);
    }
    return row;
  }

  /**
   * Parse bank SMS / push texts with the server's auto-input rules (the same rules the
   * website and the mobile app use). Preview only unless `save` is set.
   */
  async parseText(texts, { account, category, source, toAccount, save = false } = {}) {
    if (!Array.isArray(texts) || !texts.length) throw new DrebedengiError("texts: нужен непустой список строк");
    const r = await this.ref();
    const idOf = async (v, fn) => (v === undefined || v === null || v === "" ? "0" : String((await fn(v)).id));
    const params = [
      ["defPlaceFromId", await idOf(account, (v) => this.resolvePlace(v))],
      ["defCatId", await idOf(category, (v) => this.resolveCategory(v))],
      ["defSrcId", await idOf(source, (v) => this.resolveSource(v))],
      ["defPlaceToId", await idOf(toAccount, (v) => this.resolvePlace(v))],
      ["list", texts.map(String)],
    ];
    const raw = asList(await this.call("parseTextData", params));
    const rows = texts.map((t, i) => this.parsedRow(raw[i], t, i, r));
    if (!save) {
      return { saved: false, results: rows, note: "Предпросмотр. Чтобы записать операции, повторите вызов с save=true." };
    }
    // Build records for what can be saved; explain what cannot.
    const recs = [];
    const owner = new Map(); // client_id -> row
    for (const row of rows) {
      if (!row.recognized) continue;
      const when = row.date_from_text ? row.date : toApiDateTime();
      const cents = Math.abs(toCents(row.amount));
      const cur = Number(raw[row.index].cur);
      const comment = row.comment || "";
      if ((row.type === "expense" || row.type === "income") && row.account_id && (row.category_id || row.source_id)) {
        const rec = {
          client_id: nextClientId(),
          place_id: row.account_id,
          budget_object_id: row.category_id ?? row.source_id,
          sum: row.type === "expense" ? -cents : cents,
          operation_date: when,
          comment,
          currency_id: cur,
          operation_type: row.type === "expense" ? OP.expense : OP.income,
          is_duty: false,
        };
        recs.push(rec);
        owner.set(String(rec.client_id), row);
      } else if (row.type === "transfer" && row.account_id && row.to_account_id && row.account_id !== row.to_account_id) {
        const id1 = nextClientId();
        const base = { operation_date: when, comment, currency_id: cur, operation_type: OP.transfer, is_duty: false };
        recs.push({ ...base, client_id: id1, place_id: row.account_id, budget_object_id: row.to_account_id, sum: -cents });
        recs.push({ ...base, client_id: nextClientId(), client_move_id: id1, place_id: row.to_account_id, budget_object_id: row.account_id, sum: cents });
        owner.set(String(id1), row);
      } else {
        row.not_saved = row.account_id
          ? "не определена категория / источник или счёт получателя — укажите category/source/to_account по умолчанию или настройте правило автоввода"
          : "не определён счёт — укажите account по умолчанию или настройте правило автоввода";
      }
    }
    if (recs.length) {
      for (const res of await this.setRecords(recs)) {
        const row = owner.get(String(res.client_id));
        if (row) row.id = res.id;
      }
    }
    return { saved: true, saved_count: rows.filter((x) => x.id).length, results: rows };
  }
}
