// The API. Everything that carries a filter or a file is a POST with a JSON body, so no search word or account number
// ever stands in a URL (and so never in the server log). Every answer holds only what the page shows.
import { chosenProfile } from "../../../shared/node/active-profile.mjs";
import { dirname } from "node:path";
import { PROFILE_RE } from "../../../shared/node/profile-store.mjs";
import { join } from "node:path";
import { costSuggestions } from "../../documents/lib/costs.mjs";
import { logUnexpected } from "../../../shared/node/log.mjs";
import { createRouteTable } from "../../../shared/node/route-table.mjs";
import { s as sc } from "../../../shared/node/schema.mjs";
import { budget } from "./budget.mjs";
import * as df from "./employer-pay.mjs";
import * as em from "./employer.mjs";
import * as ex from "./expected.mjs";
import { fixedCosts } from "./fixed.mjs";
import * as fr from "./fronted.mjs";
import * as fuel from "./fuel.mjs";
import { commit, preview, undoImport } from "./importer.mjs";
import * as pb from "./paybacks.mjs";
import * as letters from "./letters.mjs";
import * as ps from "./payslips.mjs";
import * as q from "./query.mjs";
import { markFixed, overview, recurring } from "./reports.mjs";

export const DEMO = "jane-doe";
export const UPLOAD_LIMIT = 24 * 1024 * 1024;
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

/** Parts that only some suites have (shared/node/instance.mjs): without the feature its routes do not exist. */
const ALL_FEATURES = ["payslips", "letters", "employer", "fuel"];
const FEATURE_OF = { payslips: "payslips", letters: "letters", fuel: "fuel", employer: "employer", defence: "employer" };

/** @param {{ send: (res: any, status: number, body: any, type?: string) => void, store: any, profiles: () => Promise<string[]>, dataDir: string, lettersDir?: string, documentsDir?: string, archiveDir?: string, features?: string[] }} o */
export function createRoutes({ send, store, profiles, dataDir, lettersDir = join(dataDir, "..", "..", "berichtenbox"), documentsDir = join(lettersDir, ".."), archiveDir = "", features = ALL_FEATURES }) {
  const table = createRouteTable();
  const profileOf = async (name) => {
    if (typeof name !== "string" || !PROFILE_RE.test(name)) throw fail(400, "Bad profile name");
    if (name !== "main" && !(await profiles()).includes(name)) throw fail(404, "No such profile");
    return store.db(name);
  };
  const fileOf = (body) => {
    if (typeof body.file !== "string" || !body.file) throw fail(400, "No file", "empty");
    return Buffer.from(body.file, "base64");
  };
  const any = sc.optional(sc.any());
  // what the Documents archive of this profile states; no archive, or one that cannot be read, gives nothing
  const archived = (profile) => (archiveDir ? costSuggestions(archiveDir, profile) : []);
  const post = (path, summary, fields, run, extra = {}) => (FEATURE_OF[path.split("/")[2]] && !features.includes(FEATURE_OF[path.split("/")[2]]) ? null : table.add({
    method: "POST", path, summary, body: sc.object({ profile: sc.string({ max: 31 }), ...fields }), ...extra,
    handler: async (_req, res, c) => {
      try { return send(res, 200, await run(await profileOf(c.body.profile), c.body)); }
      // our own errors carry a status and a plain text; anything else must not put stored data into an answer or the log
      catch (e) { const known = Number(e?.status) >= 400; if (!known) logUnexpected(res.req, "finance", e); return send(res, known ? e.status : 500, { error: known ? e.message : "Something went wrong", ...(known && e.code ? { code: e.code } : {}) }); }
    },
  }));

  table.add({ method: "GET", path: "/api/profiles", summary: "Profile names and the default one.", handler: async (_req, res) => {
    const list = await profiles();
    // open the profile that holds data: main first, then any other of your own, the example only when all are empty
    const filled = (n) => store.exists(n) && q.accounts(store.db(n)).length > 0;
    const own = [...new Set(["main", ...list])].filter((n) => n !== DEMO);
    return send(res, 200, { features, profiles: list, default: chosenProfile(dirname(dataDir)) ?? own.find(filled) ?? (list.some((n) => n !== DEMO && n !== "main") || store.exists("main") ? "main" : DEMO), demo: DEMO });
  } });
  table.add({ method: "POST", path: "/api/profiles", summary: "Create an empty profile { name }.", body: sc.object({ name: sc.string({ max: 60 }) }), handler: async (_req, res, c) => {
    const name = c.body.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 31);
    if (!PROFILE_RE.test(name)) return send(res, 400, { error: "Give the profile a name with letters or digits" });
    if (name !== "main" && (await profiles()).includes(name)) return send(res, 409, { error: "That profile exists" });
    store.db(name);
    return send(res, 200, { ok: true, name });
  } });

  const noDemo = (b) => { if (b.profile === DEMO) throw fail(409, "The example profile takes no imports. Switch to your own profile first.", "demo"); };
  post("/api/import/preview", "Read a CSV export (base64) and say what an import would do; stores nothing.", { file: sc.string({ max: UPLOAD_LIMIT }) }, (db, b) => preview(db, fileOf(b)), { limit: UPLOAD_LIMIT });
  post("/api/import/commit", "Import the new rows of a CSV export (base64).", { file: sc.string({ max: UPLOAD_LIMIT }) }, (db, b) => { noDemo(b); return commit(db, fileOf(b)); }, { limit: UPLOAD_LIMIT });
  post("/api/import/undo", "Remove the rows one import added.", { id: sc.int({ min: 1 }) }, (db, b) => undoImport(db, b.id));
  post("/api/meta", "Accounts, imports and remembered merchants.", {}, (db) => ({ accounts: q.accounts(db), imports: q.imports(db), memory: q.memoryList(db) }));
  post("/api/overview", "Totals per category, month and merchant for a filter.", { filter: any }, (db, b) => overview(db, b.filter));
  post("/api/recurring", "Payments that repeat.", { filter: any }, (db, b) => recurring(db, b.filter));
  post("/api/fixed", "Fixed costs and subscriptions in a period, per month or year, with price changes.", { filter: any }, (db, b) => fixedCosts(db, b.filter));
  post("/api/fixed/mark", "What the owner says about a fixed cost: it is one, it is not, it was cancelled, and what it is for.", { k: any, id: any, state: any, note: any }, (db, b) => markFixed(db, b));
  post("/api/budget", "Paid per month per category and sub-category, and what to set aside each month.", { filter: any }, (db, b) => budget(db, b.filter));
  post("/api/expected", "Expected fixed costs next to what was paid, and fixed costs without an expected amount.", { filter: any }, (db, b) => ex.listExpected(db, b.filter));
  post("/api/expected/save", "Add or change an expected fixed cost; with a suggestion's key, confirm it.", { id: sc.optional(sc.int({ min: 1 })), kind: sc.string({ max: 10 }), payee: sc.string({ max: 80 }), cents: sc.int({ min: 1, max: 100_000_000 }), cadence: sc.string({ max: 8 }), from: any, to: any, k: sc.optional(sc.string({ max: 300 })), key: sc.optional(sc.string({ max: 100 })) },
    (db, b) => ex.saveExpected(db, b, b.key ? archived(b.profile).find((s) => s.key === b.key) : undefined));
  post("/api/expected/delete", "Delete an expected fixed cost.", { id: sc.int({ min: 1 }) }, (db, b) => ex.removeExpected(db, b.id));
  post("/api/expected/suggest", "Fixed costs the Documents archive states that were not confirmed or set aside.", {}, (db, b) => ({ items: ex.openSuggestions(db, archived(b.profile)) }));
  post("/api/expected/dismiss", "Do not offer this suggestion again.", { key: sc.string({ max: 100 }) }, (db, b) => ex.dismissSuggestion(db, b.key));
  post("/api/transactions", "One page of transactions for a filter.", { filter: any, page: any, size: any, sort: any, dir: any }, (db, b) => q.list(db, b.filter, b));
  post("/api/transaction", "Every field of one transaction.", { id: sc.int({ min: 1 }) }, (db, b) => q.detail(db, b.id));
  post("/api/review", "Merchants whose category is a guess, one page.", { page: any, size: any, filter: any }, (db, b) => q.review(db, b));
  post("/api/categorise", "Set a category, optionally remembered for the merchant.", { id: sc.int({ min: 1 }), category: sc.string({ max: 40 }), remember: any }, (db, b) => q.categorise(db, b));
  post("/api/subscription", "Mark a transaction (or its merchant) as a subscription.", { id: sc.int({ min: 1 }), sub: any, remember: any }, (db, b) => q.setSubscription(db, b));
  post("/api/own-account", "Mark a counter account as your own.", { iban: sc.string({ max: 34 }), on: any }, (db, b) => q.setOwnAccount(db, b.iban, b.on === true));
  post("/api/forget", "Forget a remembered merchant.", { mkey: sc.string({ max: 200 }) }, (db, b) => q.forget(db, b.mkey));
  post("/api/account", "Name an account.", { iban: sc.string({ max: 34 }), name: sc.string({ max: 40 }) }, (db, b) => q.renameAccount(db, b.iban, b.name));
  post("/api/export", "The filtered transactions as CSV text.", { filter: any }, (db, b) => ({ csv: q.exportCsv(db, b.filter) }));

  post("/api/paybacks/suggest", "Unallocated money received with the expenses it may pay back, one page.", { page: any, size: any }, (db, b) => pb.suggestPage(db, b));
  post("/api/paybacks/tx", "One transaction's linked paybacks and candidates.", { id: sc.int({ min: 1 }), q: any }, (db, b) => pb.forTx(db, b));
  post("/api/paybacks/link", "Link money received to money paid, for an amount.", { inId: sc.int({ min: 1 }), outId: sc.int({ min: 1 }), cents: any, confidence: any }, (db, b) => pb.link(db, b));
  post("/api/paybacks/unlink", "Remove a link and do not make it again.", { inId: sc.int({ min: 1 }), outId: sc.int({ min: 1 }) }, (db, b) => pb.unlink(db, b));
  post("/api/paybacks/reject", "Not this expense, or not a payback at all.", { inId: sc.int({ min: 1 }), outId: any }, (db, b) => pb.reject(db, b));
  post("/api/paybacks/expect", "What is expected back on an expense.", { id: sc.int({ min: 1 }), cents: any }, (db, b) => pb.setExpected(db, b));
  post("/api/paybacks/owed", "What is still owed: shared costs per period and expected paybacks.", {}, (db) => pb.owed(db));
  post("/api/paybacks/rules", "Shared costs, group buy rules and a page of links.", { page: any, size: any }, (db, b) => pb.rulesAndLinks(db, b));
  post("/api/paybacks/rule", "Save a group buy rule from one payment.", { rule: any }, (db, b) => pb.saveRule(db, b.rule ?? {}));
  post("/api/paybacks/rule/delete", "Delete a group buy rule; its links stay.", { id: sc.int({ min: 1 }) }, (db, b) => pb.deleteRule(db, b));
  post("/api/paybacks/share", "Save a shared recurring cost from one payment.", { share: any }, (db, b) => pb.saveShare(db, b.share ?? {}));
  post("/api/paybacks/share/delete", "Delete a shared cost; its links stay.", { id: sc.int({ min: 1 }) }, (db, b) => pb.deleteShare(db, b));
  post("/api/paybacks/match", "Link what shared costs and automatic rules are sure about.", {}, (db) => pb.autoMatch(db));

  post("/api/fronted/people", "Money fronted or lent per person: paid back and still open.", {}, (db) => fr.people(db));
  post("/api/fronted/incoming", "Money received from people that has no name yet, one page.", { page: any, size: any, q: any }, (db, b) => fr.incoming(db, b));
  post("/api/fronted/set", "A payment, or a part of it, was made for a person; 0 removes that.", { id: sc.int({ min: 1 }), person: sc.string({ max: 60 }), cents: any, note: any }, (db, b) => fr.setFronted(db, b));
  post("/api/fronted/repaid", "Fronted money that came back outside the bank.", { id: sc.int({ min: 1 }), cents: any }, (db, b) => fr.repaidByHand(db, b));
  post("/api/fronted/assign", "Money received belongs to a person, and to the payment it repays.", { inId: sc.int({ min: 1 }), person: sc.string({ max: 60 }), outId: any }, (db, b) => fr.assign(db, b));
  post("/api/fronted/unassign", "Take the person off money received.", { inId: sc.int({ min: 1 }) }, (db, b) => fr.unassign(db, b));

  post("/api/employer/summary", "Costs the employer pays (paid, reimbursed, own) and money lent with what is still open.", {}, (db) => em.summary(db));
  post("/api/employer/mark", "The employer does, or does not, pay for this payee.", { id: sc.int({ min: 1 }), on: any }, (db, b) => em.setFinanced(db, { id: b.id, on: b.on === true }));
  post("/api/employer/match", "Link the employer's money to financed costs, exact amounts only.", {}, (db) => em.matchFinanced(db));

  post("/api/employer-pay/list", "Payments from your employer with suggested expenses, one page.", { status: any, q: any, page: any, size: any }, (db, b) => df.list(db, b));
  post("/api/employer-pay/search", "Open expenses by words or amount, between dates.", { q: any, from: any, to: any }, (db, b) => df.search(db, b));
  post("/api/employer-pay/link", "Link one employer payment to the expenses it repays.", { inId: sc.int({ min: 1 }), outIds: any, confidence: any }, (db, b) => df.linkExpenses(db, b));
  post("/api/employer-pay/mark", "Salary, irregular, real income, or undo.", { id: sc.int({ min: 1 }), state: sc.string({ max: 10 }) }, (db, b) => df.mark(db, b));
  post("/api/employer-pay/auto", "Link the payments that have exactly one certain expense.", {}, (db) => df.linkSure(db));

  // no files given: the PDFs waiting in the inbox folders, and those of the folders of saved documents
  const slips = async (b) => (b.files === undefined ? [...await ps.inboxFiles(dataDir), ...await ps.documentFiles(documentsDir)] : ps.uploaded(b.files));
  post("/api/payslips/preview", "Read payslip PDFs (inbox, or { files }) and say what an import would do; stores nothing.", { files: any }, async (db, b) => { if (b.files === undefined) noDemo(b); return ps.preview(db, await slips(b)); }, { limit: UPLOAD_LIMIT });
  post("/api/payslips/commit", "Store the new payslips.", { files: any }, async (db, b) => { noDemo(b); return ps.commit(db, await slips(b)); }, { limit: UPLOAD_LIMIT });
  post("/api/payslips/list", "Stored payslips and totals per year and employer.", {}, (db) => ps.list(db));
  post("/api/payslips/update", "Correct a payslip by hand.", { id: sc.int({ min: 1 }), fields: any, types: any }, (db, b) => ps.update(db, b));
  post("/api/payslips/annual", "Correct the figures of an annual statement.", { id: sc.int({ min: 1 }), wage: any, tax: any }, (db, b) => ps.updateAnnual(db, b));
  post("/api/payslips/add", "Add a payment without a document, such as a yearly correction.", { employer: any, period: any, gross: any, taxWithheld: any, net: any }, (db, b) => ps.addByHand(db, b));
  post("/api/payslips/delete", "Delete a stored payslip.", { id: sc.int({ min: 1 }) }, (db, b) => ps.remove(db, b.id));
  // letters saved from the MijnOverheid Berichtenbox (ROADMAP: owner request): read from the letters folder on this PC
  post("/api/letters/preview", "Say what an import of the saved government letters would do; stores nothing.", {}, (db, b) => { noDemo(b); return letters.preview(db, lettersDir, documentsDir); });
  const edit = sc.object({ messageId: sc.string({ max: 200 }), kind: sc.string({ max: 10 }), cents: sc.int({ min: 0 }), due: sc.string({ max: 10 }), reference: sc.string({ max: 35 }) });
  post("/api/letters/commit", "Store the new government letters, with the corrections made in the preview.", { edits: sc.optional(sc.array(edit, { max: 5000 })) }, (db, b) => { noDemo(b); return letters.commit(db, lettersDir, b.edits, documentsDir); }, { limit: 1536 * 1024 });
  post("/api/letters/list", "One page of government letters with what is paid and open.", { page: any, size: any, show: any }, (db, b) => letters.list(db, b));
  post("/api/letters/update", "Correct a letter or mark it dealt with.", { id: sc.int({ min: 1 }), kind: any, cents: any, due: any, handled: any }, (db, b) => letters.update(db, b));
  post("/api/letters/pdf", "One attached PDF of a stored letter.", { id: sc.int({ min: 1 }), index: sc.int({ min: 0, max: 20 }) }, (db, b) => { noDemo(b); return letters.pdf(db, lettersDir, b, documentsDir); });
  post("/api/fuel/months", "Travel reimbursement and fuel spend per month.", {}, (db) => fuel.months(db));
  post("/api/fuel/month", "Payments of one month that are or could be fuel.", { month: sc.string({ max: 7 }), q: any }, (db, b) => fuel.month(db, b));
  post("/api/fuel/mark", "This payment is, or is not, fuel.", { id: sc.int({ min: 1 }), on: any }, (db, b) => fuel.mark(db, b));

  const api = async (req, res, url) => {
    if (await table.dispatch(req, res, url.pathname, { send: (_q, r, st, b) => send(r, st, b), url })) return true;
    send(res, 404, { error: "not found" });
    return true;
  };
  return { table, api };
}
