// Government letters saved from the MijnOverheid Berichtenbox: read the folder's index.csv, pick out what must be paid or
// received, when and with which reference, and say which bank transaction settles it. Only these figures are stored; the
// text of a letter and its PDF stay in the folder.

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { signedCents } from "../../../shared/js/money.mjs";
import { isoDay } from "../../../shared/js/day.mjs";
import { transaction } from "./db.mjs";
import { parseAnnual, parsePayslip, senderByTerm } from "./payslip-parse.mjs";

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const MAX_LETTERS = 5000, MAX_TEXT = 1024 * 1024, MAX_PDF = 4 * 1024 * 1024;
export const KINDS = ["pay", "receive", "info"];
const MONTHS = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];

/** A path inside the letters folder; anything that leaves it is refused. */
export function inside(root, rel) {
  const base = resolve(root), path = resolve(base, rel);
  if (!path.startsWith(base + sep)) throw fail(400, "Bad file", "lettersFile");
  return path;
}

/** Comma separated text with quoted fields, to rows of strings. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (s[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const AMOUNT = /(?:€|EUR)\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d\d|-))?/;
const toCents = (m) => signedCents(`${m[1]},${m[2] && m[2] !== "-" ? m[2] : "00"}`) ?? 0;
// the best wording first; a line about a limit ("lager dan") names no amount of this letter
const WORDS = [
  ["receive", /terug te (?:ontvangen|krijgen)|te ontvangen|u krijgt\b|u ontvangt\b|krijgt u (?:nog )?(?=€|EUR)/i],
  ["pay", /saldo te betalen|totaal te betalen|te betalen|u moet\b.*betalen|betaal\b.*(?:€|EUR)/i],
  ["pay", /totaalbedrag/i],
];
const LIMIT = /lager dan|hoger (?:is )?dan|minder dan|meer dan|maximaal|minimaal/i;

export function amountOf(text) {
  const lines = text.split(/\r?\n/);
  for (const [kind, words] of WORDS) {
    for (const [i, line] of lines.entries()) {
      if (LIMIT.test(line)) continue;
      const at = line.search(words);
      if (at < 0) continue;
      // a label alone on its line has its amount on the next one
      const next = lines.slice(i + 1).find((l) => l.trim()) ?? "";
      const m = AMOUNT.exec(line.slice(at)) ?? (/^\s*(?:€|EUR)/.test(next) && /^[^\d€]{0,40}:?\s*$/.test(line.slice(at)) ? AMOUNT.exec(next) : null);
      if (m && toCents(m) > 0) return { kind, cents: toCents(m) };
    }
  }
  return { kind: "info", cents: 0 };
}

const DATE = new RegExp(`(\\d{1,2})[ -](${MONTHS.join("|")}|\\d\\d)[ -](20\\d\\d)`, "i");
function isoDate(m) {
  const month = /^\d+$/.test(m[2]) ? Number(m[2]) : MONTHS.indexOf(m[2].toLowerCase()) + 1;
  if (month < 1 || month > 12 || Number(m[1]) < 1 || Number(m[1]) > 31) return "";
  return `${m[3]}-${String(month).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}
/** The day by which to pay: the first date right after "uiterlijk", "vervaldag" or "vóór" that is not about an objection. */
export function dueOf(text, sent) {
  const flat = text.replace(/\s+/g, " ");
  for (const m of flat.matchAll(/uiterlijk|vervaldatum|vervaldag|betaal (?:dit )?v[oó]{2}r|betalen v[oó]{2}r/gi)) {
    if (/bezwaar|beroep|kwijtschelding/i.test(flat.slice(Math.max(0, m.index - 80), m.index))) continue;
    const found = DATE.exec(flat.slice(m.index, m.index + 60));
    const day = found ? isoDate(found) : "";
    if (day && day >= sent) return day;
  }
  // a tax assessment names the day first: "Op 1 mei 2099 moet het bedrag ... zijn bijgeschreven"
  const first = new RegExp(`\\bop (${DATE.source}) moet\\b`, "i").exec(flat);
  const day = first ? isoDate(DATE.exec(first[1])) : "";
  return day && day >= sent ? day : "";
}

/** The payment reference (16 digits), when the letter names one. */
export function referenceOf(text) {
  const flat = text.replace(/\s+/g, " ");
  const named = /betalingskenmerk\D{0,100}?((?:\d[ .]?){15}\d)/i.exec(flat);
  if (named) return named[1].replace(/\D/g, "");
  const grouped = new Set([...flat.matchAll(/\b\d{4} \d{4} \d{4} \d{4}\b/g)].map((m) => m[0].replaceAll(" ", "")));
  return grouped.size === 1 ? [...grouped][0] : "";
}

const unguard = (s) => (/^'[=+\-@]/.test(s) ? s.slice(1) : s);
async function textOf(path) {
  const info = await stat(path).catch(() => null);
  return info && info.size <= MAX_TEXT ? readFile(path, "utf8") : "";
}

/** The rows of index.csv: id, day, folder, sender, subject, text file and attached files. */
export async function readIndex(root) {
  if (!existsSync(join(root, "index.csv"))) throw fail(404, "No saved letters found (index.csv is missing)", "lettersMissing");
  const [head, ...rows] = parseCsv(await readFile(join(root, "index.csv"), "utf8"));
  const col = Object.fromEntries((head ?? []).map((name, i) => [name, i]));
  if (["folder", "date", "sender", "subject", "text_file", "attachments", "message_id"].some((n) => col[n] === undefined)) throw fail(400, "index.csv has other columns", "lettersColumns");
  const out = [];
  for (const r of rows.slice(0, MAX_LETTERS)) {
    const get = (n) => unguard(r[col[n]] ?? ""), folder = get("folder"), id = get("message_id"), date = get("date");
    if (!id || !/^\d{4}-\d\d-\d\d$/.test(date)) continue;
    const files = get("attachments").split("; ").filter(Boolean).map((n) => `${folder}/${n}`);
    out.push({ messageId: id, folder, date, sender: get("sender").slice(0, 120), subject: get("subject").slice(0, 200), textFile: get("text_file"), files });
  }
  return out;
}

/** The rows of one index file with the named columns, as objects; none when the file or a column is missing. */
async function indexRows(path, needed) {
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return [];
  const [head = [], ...rows] = parseCsv(text);
  if (!needed.every((n) => head.includes(n))) return [];
  return rows.slice(0, MAX_LETTERS).map((r) => Object.fromEntries(head.map((n, i) => [n, unguard(r[i] ?? "")])));
}

/** A payment specification or an annual statement: it goes into the payslips, not here. */
function isPayment(buf) {
  try { parsePayslip(buf); return true; } catch { /* not a specification */ }
  try { return !!parseAnnual(buf); } catch { return false; }
}

const senderOfText = (text) => senderByTerm(text.replace(/\s/g, "").toUpperCase());

/** Saved documents and messages under the data root (index.csv with a document_id, index_messages.csv), as letters.
 * A file is kept as "@<folder>/<path>". Messages are correspondence only: never an amount or a payment. */
export async function readSaved(base) {
  const out = [];
  const subs = (await readdir(base, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  for (const sub of subs) {
    const root = join(base, sub);
    for (const r of await indexRows(join(root, "index.csv"), ["date", "title", "file", "document_id"])) {
      if (!r.document_id || !/^\d{4}-\d\d-\d\d$/.test(r.date) || !/\.pdf$/i.test(r.file)) continue;
      let rel = r.file;
      if (!existsSync(inside(root, rel))) rel = `documents/${rel}`;
      const info = await stat(inside(root, rel)).catch(() => null);
      if (!info || info.size > MAX_PDF || isPayment(await readFile(inside(root, rel)))) continue;
      const text = await textOf(inside(root, rel.replace(/\.pdf$/i, ".pdftext.txt")));
      const { kind, cents } = amountOf(text);
      out.push({ messageId: `doc:${r.document_id}`, folder: `@${sub}`, date: r.date, sender: senderOfText(text), subject: r.title.slice(0, 200), kind, cents,
        due: kind === "pay" ? dueOf(text, r.date) : "", reference: kind === "info" ? "" : referenceOf(text), files: [`@${sub}/${rel}`] });
    }
    for (const r of await indexRows(join(root, "index_messages.csv"), ["date", "subject", "text_file", "attachments", "id"])) {
      if (!(r.id || r.text_file) || !/^\d{4}-\d\d-\d\d$/.test(r.date)) continue;
      const at = r.text_file.split("/").slice(0, -1).join("/");
      const files = r.attachments.split("; ").filter(Boolean).map((n) => `@${sub}/${at}/${n}`);
      const text = await textOf(inside(root, r.text_file));
      out.push({ messageId: `msg:${r.id || r.text_file}`, folder: `@${sub}`, date: r.date, sender: senderOfText(text), subject: r.subject.slice(0, 200), kind: "info", cents: 0, due: "", reference: "", files });
    }
  }
  return out;
}

/** The letters folder and the other saved documents together; at least one of the two must be there. */
async function readAll(root, base) {
  const saved = base ? await readSaved(base) : [];
  return existsSync(join(root, "index.csv")) || !saved.length ? [...await readFolder(root), ...saved] : saved;
}

/** The letters in the folder, with what could be read from each. */
export async function readFolder(root) {
  const listed = new Map();
  const names = async (folder) => listed.get(folder) ?? listed.set(folder, await readdir(inside(root, folder)).catch(() => [])).get(folder);
  const out = [];
  for (const { textFile, ...row } of await readIndex(root)) {
    const { folder, date, files } = row;
    let text = "";
    const present = files.length ? await names(folder) : [];
    for (const file of files) {
      const extracted = file.replace(/\.pdf$/i, ".pdftext.txt");
      if (present.includes(extracted.slice(folder.length + 1))) text += await textOf(inside(root, extracted)) + "\n";
    }
    text += await textOf(inside(root, textFile));
    const { kind, cents } = amountOf(text);
    out.push({ ...row, kind, cents, due: kind === "pay" ? dueOf(text, date) : "", reference: kind === "info" ? "" : referenceOf(text) });
  }
  return out;
}

const split = (db, items) => {
  const known = db.prepare("SELECT 1 FROM letter WHERE messageId = ?");
  const fresh = items.filter((i) => !known.get(i.messageId));
  return { fresh, duplicates: items.length - fresh.length };
};

export async function preview(db, root, base = "") {
  const { fresh, duplicates } = split(db, await readAll(root, base));
  return {
    fresh: fresh.length, duplicates, withAmount: fresh.filter((i) => i.cents).length, withReference: fresh.filter((i) => i.reference).length,
    items: fresh.sort((a, b) => b.date.localeCompare(a.date)).map(({ messageId, date, sender, subject, kind, cents, due, reference }) => ({ messageId, date, sender, subject, kind, cents, due, reference })),
  };
}

const badValue = () => fail(400, "Bad value", "badValue");
const goodKind = (v) => KINDS.includes(v);
const goodCents = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 1e11;
const goodDue = (v) => v === "" || /^20\d\d-\d\d-\d\d$/.test(v);
const goodReference = (v) => typeof v === "string" && (v === "" || /^\d{8,35}$/.test(v));

/** What the person corrected in the preview, by message id; a bad value refuses the whole import. */
function corrections(edits) {
  const out = new Map();
  for (const e of edits) {
    if (!goodKind(e.kind) || !goodCents(e.cents) || !goodDue(e.due) || !goodReference(e.reference)) throw badValue();
    out.set(e.messageId, { kind: e.kind, cents: e.cents, due: e.due, reference: e.reference });
  }
  return out;
}

export async function commit(db, root, edits = [], base = "") {
  const byId = corrections(edits);
  const { fresh, duplicates } = split(db, await readAll(root, base));
  const add = db.prepare("INSERT OR IGNORE INTO letter(messageId, folder, date, sender, subject, kind, cents, due, reference, files, at, edited) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let added = 0;
  transaction(db, () => {
    for (const found of fresh) {
      const fix = byId.get(found.messageId), i = { ...found, ...fix };
      added += Number(add.run(i.messageId, i.folder, i.date, i.sender, i.subject, i.kind, i.cents, i.due, i.reference, JSON.stringify(i.files), new Date().toISOString(), fix ? 1 : 0).changes);
    }
  });
  return { added, skipped: duplicates };
}

const shift = (iso, days) => new Date(Date.parse(iso + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);

/** For each letter with an amount: paid, partly, likely or open, with the transactions that say so.
 * A payment reference is proof; without one only the exact amount around the date counts, and each payment serves one letter. */
export function settle(letters, txs, today) {
  const used = new Set(), digits = txs.map((x) => `${x.paymentRef} ${x.description}`.replace(/(?<=\d)[ .](?=\d)/g, ""));
  const byDate = [...letters].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const found = new Map();
  const signOk = (letter, x) => (letter.kind === "pay" ? x.amount < 0 : x.amount > 0);
  for (const l of byDate) {
    if (l.kind === "info" || !l.cents || !l.reference) continue;
    const hits = txs.filter((x, i) => !used.has(x.id) && signOk(l, x) && x.date >= shift(l.date, -7) && digits[i].includes(l.reference));
    let sum = 0;
    const taken = [];
    for (const x of hits.sort((a, b) => a.date.localeCompare(b.date))) {
      if (sum >= l.cents) break;
      sum += Math.abs(x.amount); used.add(x.id); taken.push(x);
    }
    if (taken.length) found.set(l.id, { status: sum >= l.cents ? "paid" : "partly", paid: sum, txs: taken });
  }
  for (const l of byDate) {
    if (l.kind === "info" || !l.cents || found.has(l.id)) continue;
    const last = shift(l.due > l.date ? l.due : l.date, 60);
    const hit = txs.find((x) => !used.has(x.id) && signOk(l, x) && Math.abs(x.amount) === l.cents && x.date >= shift(l.date, -3) && x.date <= last);
    if (hit) { used.add(hit.id); found.set(l.id, { status: "likely", paid: l.cents, txs: [hit] }); }
  }
  return letters.map((l) => {
    const none = l.kind === "info" || !l.cents;
    const match = found.get(l.id) ?? { status: none ? "none" : "open", paid: 0, txs: [] };
    const status = l.handled === "paid" ? "done" : l.handled === "ignored" ? "ignored" : match.status;
    return { ...l, status, paid: match.paid, overdue: (status === "open" || status === "partly") && !!l.due && l.due < today,
      txs: match.txs.map((x) => ({ id: x.id, date: x.date, amount: x.amount, name: x.name })) };
  });
}

export const SHOW = ["open", "amounts", "all"];
/** One page of letters with their status, newest first. */
export function list(db, { page = 0, size = 25, show = "amounts" } = {}, today = isoDay()) {
  const rows = db.prepare("SELECT id, folder, date, sender, subject, kind, cents, due, reference, files, handled, edited FROM letter ORDER BY date DESC, id DESC").all();
  const first = rows.at(-1)?.date;
  const txs = first ? db.prepare("SELECT id, date, amount, name, paymentRef, description FROM tx WHERE date >= ? ORDER BY date, id").all(shift(String(first), -7)) : [];
  const all = settle(/** @type {any[]} */ (rows), /** @type {any[]} */ (txs), today);
  const open = all.filter((l) => l.status === "open" || l.status === "partly");
  const wanted = show === "all" ? all : show === "open" ? open : all.filter((l) => l.status !== "none");
  const per = Math.min(Math.max(Math.trunc(Number(size)) || 25, 1), 100), pages = Math.max(1, Math.ceil(wanted.length / per));
  const at = Math.min(Math.max(Math.trunc(Number(page)) || 0, 0), pages - 1);
  return {
    total: all.length, count: wanted.length, page: at, pages,
    openCount: open.length, openCents: open.filter((l) => l.kind === "pay").reduce((s, l) => s + l.cents - l.paid, 0),
    items: wanted.slice(at * per, (at + 1) * per).map(({ files, ...l }) => ({ ...l, files: JSON.parse(files).map((f) => f.split("/").at(-1)) })),
  };
}

/** A correction by hand: what the letter asks, or that it is dealt with. */
export function update(db, { id, kind, cents, due, handled }) {
  if (!db.prepare("SELECT 1 FROM letter WHERE id = ?").get(id)) throw fail(404, "No such letter");
  const bad = badValue;
  const set = [], values = [];
  if (kind !== undefined) { if (!KINDS.includes(kind)) throw bad(); set.push("kind = ?"); values.push(kind); }
  if (cents !== undefined) { if (!Number.isSafeInteger(cents) || cents < 0 || cents > 1e11) throw bad(); set.push("cents = ?"); values.push(cents); }
  if (due !== undefined) { if (due !== "" && !/^20\d\d-\d\d-\d\d$/.test(due)) throw bad(); set.push("due = ?"); values.push(due); }
  if (handled !== undefined) { if (!["", "paid", "ignored"].includes(handled)) throw bad(); set.push("handled = ?"); values.push(handled); }
  const edited = kind !== undefined || cents !== undefined || due !== undefined;
  if (edited) set.push("edited = 1");
  const cols = set.join(", ");   // each part is a fixed column name with a ? value
  if (set.length) db.prepare(`UPDATE letter SET ${cols} WHERE id = ?`).run(...values, id);
  return { ok: true };
}

/** One PDF of a stored letter, from the folder. */
export async function pdf(db, root, { id, index }, base = "") {
  const row = db.prepare("SELECT files FROM letter WHERE id = ?").get(id);
  const rel = row ? JSON.parse(String(row.files))[index] : undefined;
  if (!rel) throw fail(404, "No such file", "lettersFile");
  const path = rel.startsWith("@") ? inside(base || resolve(root, ".."), rel.slice(1)) : inside(root, rel), info = await stat(path).catch(() => null);
  if (!info || info.size > MAX_PDF || !/\.pdf$/i.test(path)) throw fail(404, "No such file", "lettersFile");
  return { name: rel.split("/").at(-1), data: (await readFile(path)).toString("base64") };
}
