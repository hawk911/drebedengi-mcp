// End-to-end test against the public demo account (demo@example.com / demo).
// Creates records and deletes them afterwards.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/server.js"],
  env: { ...process.env, DREBEDENGI_LOGIN: "demo@example.com", DREBEDENGI_PASSWORD: "demo", DREBEDENGI_API_ID: "demo_api", DREBEDENGI_ENV_FILE: "nonexistent" },
});
const client = new Client({ name: "e2e", version: "1" });
await client.connect(transport);
const tools = (await client.listTools()).tools.map((t) => t.name);
console.log("tools:", tools.join(", "));

let failed = 0;
async function call(name, args, check = () => true, expectError = false) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  let data; try { data = JSON.parse(text); } catch { data = text; }
  const good = expectError ? !!r.isError : !r.isError && check(data);
  if (!good) failed++;
  console.log(`${good ? "PASS" : "FAIL"} ${name} ${JSON.stringify(args)} -> ${text.slice(0, 300).replace(/\s+/g, " ")}`);
  return data;
}

await call("get_balance", {}, (d) => d.accounts.length > 0);
await call("list_accounts", {}, (d) => d.length > 0);
await call("list_categories", { kind: "expense" }, (d) => d.some((x) => x.name.includes("/")));
await call("list_categories", { kind: "income" }, (d) => d.length > 0);
await call("list_tags", {}, (d) => d.length > 0);
await call("list_currencies", {}, (d) => d.some((x) => x.is_default));
await call("get_transactions", { period: "this_month", type: "expense", limit: 3 }, (d) => d.transactions.length === 3 && d.transactions[0].category);
await call("get_transactions", { date_from: "2026-10-01", date_to: "2026-10-31", search: "перекресток", limit: 2 }, (d) => d.total >= 0);
await call("get_transactions", { period: "all_time", type: "transfer", limit: 2 }, (d) => d.transactions[0].to_account);
await call("get_report", { period: "this_month", group_by: "category" }, (d) => d.rows.length > 0);
await call("get_report", { period: "this_year", group_by: "source", average: "month", currency: "RUB" }, (d) => d.rows.length > 0);

// writes
const exp = await call("add_expense", { amount: 123.45, category: "еда", account: "Сбербанк", comment: "MCP e2e" }, (d) => d.amount === -123.45);
await call("update_transaction", { id: exp.id, amount: 200, comment: "MCP e2e upd" }, (d) => d.after.amount === -200 && d.after.comment === "MCP e2e upd");
await call("delete_transaction", { id: exp.id }, (d) => d.deleted.id === exp.id);
const inc = await call("add_income", { amount: 10, source: "Фазерлинк", account: "Сбербанк", date: "2026-11-07 09:30" }, (d) => d.amount === 10 && d.date === "2026-11-07 09:30:00");
await call("delete_transaction", { id: inc.id }, (d) => d.deleted);
const tr = await call("add_transfer", { amount: 5, from_account: "Сбербанк", to_account: "Газпромбанк", comment: "MCP e2e" }, (d) => d.ids.length === 2);
await call("update_transaction", { id: tr.ids[1], amount: 7, comment: "MCP e2e upd" }, (d) => d.after.amount === -7 && d.after.to_amount === 7 && d.after.comment === "MCP e2e upd");
await call("delete_transaction", { id: tr.ids[0] }, (d) => d.deleted.type === "transfer");
const rc = await call("add_receipt", { items: [{ amount: 10, category: "еда" }, { amount: 5.5, category: "еда", comment: "позиция 2" }], account: "Сбербанк", comment: "MCP e2e" },
  (d) => d.items.length === 2 && d.total === -15.5 && d.items.every((x) => x.receipt_group_id === d.receipt_group_id));
for (const x of rc.items ?? []) await call("delete_transaction", { id: x.id }, (d) => d.deleted);
const ex = await call("add_currency_exchange", { from_amount: 90, from_currency: "RUB", to_amount: 1, to_currency: "USD", account: "Сбербанк" }, (d) => d.ids.length === 2);
await call("update_transaction", { id: ex.ids[0], amount: 180, to_amount: 2 }, (d) => d.after.amount === -180 && d.after.to_amount === 2);
await call("delete_transaction", { id: ex.ids[0] }, (d) => d.deleted.type === "exchange");
// directories: rename / hide / move / delete
const cat = await call("create_category", { kind: "category", name: "MCP e2e cat" }, (d) => d.id > 0);
await call("update_object", { kind: "category", target: cat.id, name: "MCP e2e cat2", hidden: true, parent: "еда" },
  (d) => d.after.name.endsWith("Еда / MCP e2e cat2") && d.after.hidden === true && d.before.hidden === false);
await call("list_categories", { kind: "expense", include_hidden: true }, (d) => d.some((x) => x.id === cat.id && x.hidden && x.parent_id !== -1));
await call("update_object", { kind: "category", target: cat.id, hidden: false, parent: "root" }, (d) => d.after.name === "MCP e2e cat2" && !d.after.hidden);
await call("update_object", { kind: "category", target: cat.id, parent: cat.id }, undefined, true); // into itself: refused locally
const catExp = await call("add_expense", { amount: 1, category: cat.id, account: "Сбербанк", comment: "MCP e2e" }, (d) => d.id > 0);
await call("delete_object", { kind: "category", target: cat.id }, undefined, true); // refused: an operation refers to it
await call("delete_transaction", { id: catExp.id }, (d) => d.deleted);
await call("delete_object", { kind: "category", target: cat.id }, (d) => d.deleted.id === cat.id);
const tag = await call("create_category", { kind: "tag", name: "MCP e2e tag" }, (d) => d.id > 0);
await call("update_object", { kind: "tag", target: tag.id, name: "MCP e2e tag2", hidden: true }, (d) => d.after.name === "MCP e2e tag2");
await call("delete_object", { kind: "tag", target: tag.id }, (d) => d.deleted.kind === "tag");
const acc = await call("create_category", { kind: "account", name: "MCP e2e acc" }, (d) => d.id > 0);
await call("update_object", { kind: "account", target: acc.id, name: "MCP e2e acc2", description: "e2e" }, (d) => d.after.name === "MCP e2e acc2");
await call("delete_object", { kind: "account", target: acc.id }, (d) => d.deleted.id === acc.id);

// savings and shopping lists
await call("list_savings", {}, (d) => d.goals.length > 0 && d.shopping_lists.length > 0);
const item = await call("add_shopping_item", { name: "MCP e2e item", list: "Список для магазина", price: 99.9, comment: "e2e" }, (d) => d.id > 0 && d.price === 99.9);
await call("update_savings_item", { id: item.id, name: "MCP e2e item2", amount: 120 }, (d) => d.after.name === "MCP e2e item2" && d.after.price === 120);
await call("list_savings", {}, (d) => d.shopping_lists.some((l) => l.items.some((i) => i.id === item.id && i.price === 120)));
await call("delete_savings_item", { id: item.id }, (d) => d.deleted.id === item.id);
await call("list_savings", {}, (d) => !JSON.stringify(d).includes("MCP e2e"));

// bank SMS parsing
const sms = ["Покупка 349.90р Карта*1234 PYATEROCHKA Баланс 10000р", "просто текст"];
await call("parse_bank_text", { texts: sms, account: "Сбербанк", category: "еда" },
  (d) => !d.saved && d.results[0].amount === -349.9 && d.results[0].account?.includes("Сбербанк") && d.results[1].recognized === false);
const parsed = await call("parse_bank_text", { texts: [sms[0]], account: "Сбербанк", category: "еда", save: true }, (d) => d.saved_count === 1 && d.results[0].id > 0);
await call("delete_transaction", { id: parsed.results[0].id }, (d) => d.deleted.amount === -349.9);

// leftovers check
await call("get_transactions", { period: "all_time", search: "MCP e2e", limit: 10 }, (d) => d.total === 0);
await call("list_categories", { kind: "expense", include_hidden: true }, (d) => !d.some((x) => x.name.includes("MCP e2e")));
await call("list_accounts", { include_hidden: true }, (d) => !d.some((x) => x.name.includes("MCP e2e")));
// error paths
await call("add_expense", { amount: 1, category: "несуществующая категория xyz", account: "Сбербанк" }, undefined, true);
await call("delete_transaction", { id: 1 }, undefined, true);

await client.close();
console.log(failed === 0 ? "ALL PASSED" : `${failed} FAILED`);
process.exit(failed ? 1 : 0);
