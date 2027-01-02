// Finance: the page shell, tabs and filters. The server does all the maths (lib/); the page asks and draws.

import { choiceFilter } from "/shared/js/choice-filter.mjs";
import { showPageError, loadingState } from "/shared/js/data-states.mjs";
import { pageTabsView } from "/shared/js/parts.mjs";
import { ask } from "/shared/js/dialog.mjs";
import { initFeedback, toast } from "/shared/js/feedback.mjs";
import { hubNames } from "/shared/js/hub-names.mjs";
import { applyStatic } from "/shared/js/i18n-app.mjs";
import { PERIOD_MODES, periodPicker } from "/shared/js/period-picker.mjs";
import { draw, fresh, html, live } from "/shared/js/view.mjs";
import * as budget from "./app-budget.mjs";
import * as fixed from "./app-fixed.mjs";
import * as fuel from "./app-fuel.mjs";
import * as importing from "./app-import.mjs";
import * as letters from "./app-letters.mjs";
import * as lists from "./app-lists.mjs";
import * as overview from "./app-overview.mjs";
import * as paybacks from "./app-paybacks.mjs";
import * as payslips from "./app-payslips.mjs";
import * as transactions from "./app-transactions.mjs";
import { GROUPS } from "./categories.mjs";
import { call, categoryPicker, HDR, newest, period, periodKey, state } from "./ctx.mjs";
import { cents, shortIban } from "./format.mjs";
import { locale, t } from "./i18n.mjs";

const TABS = ["overview", "transactions", "paybacks", "review", "recurring", "fixed", "budget", "payslips", "fuel", "letters", "import"];
/** Tabs that exist only where the suite has the feature. */
const FEATURE_TABS = ["payslips", "fuel", "letters"];
const KINDS = ["expense", "refund", "income", "transfer"];
const $ = (s) => /** @type {any} */ (document.querySelector(s));
let data = null, seq = 0, busy = false, searchTimer = 0;

const go = {
  draw: () => render(),
  refresh: () => load(),
  reload: () => { data = null; load(); },
  openTx: (id) => { state.filter = {}; state.periods.main = { mode: "all" }; state.tab = "transactions"; state.page = 0; state.open = id; data = null; load(); },
  pick: (filter, when) => {
    state.filter = { ...state.filter, category: undefined, merchant: undefined, ...filter, ...(filter.category ? { groups: undefined } : {}) };
    // the transactions show the period you came from, or the one that was clicked
    state.periods.main = when || (state.tab === "overview" ? state.periods.main : { mode: "all" });
    state.tab = "transactions"; state.page = 0; state.open = null; data = null; load();
  },
};

async function load() {
  const mine = ++seq, tab = state.tab;
  busy = true; render();
  try {
    state.meta = await call("/api/meta");
    const next = tab === "overview" ? await overview.load() : tab === "transactions" ? await transactions.load()
      : tab === "paybacks" ? await paybacks.load() : tab === "review" ? await lists.loadReview() : tab === "recurring" ? await lists.loadRecurring() : tab === "fixed" ? await fixed.load() : tab === "budget" ? await budget.load()
      : tab === "payslips" ? await payslips.load() : tab === "fuel" ? await fuel.load() : tab === "letters" ? await letters.load() : {};
    if (mine !== seq) return;   // a newer request is on its way
    data = next;
    $("#page-error")?.remove();
  } catch (e) { if (mine !== seq) return; showPageError(e, { message: t("couldNotLoad"), host: undefined, onRetry: load }); }
  busy = false; render();
}

function setFilter(patch, wait = 0) {
  Object.assign(state.filter, patch);
  state.page = 0; state.open = null;
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(load, wait);
}
function setPeriod(value) {
  state.periods[periodKey()] = value;
  state.page = 0; state.open = null;
  // own dates are typed one at a time: wait for the second
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(load, value.mode === "range" ? 400 : 0);
  render();
}

function filters() {
  const f = state.filter, tab = state.tab, rows = tab === "transactions";
  const euros = (c) => (c === undefined ? "" : String(c / 100));
  const field = (label, control) => html`<label class="field"><span class="field__label">${label}</span>${control}</label>`;
  const accounts = state.meta.accounts.map((a) => ({ id: a.iban, label: a.name || shortIban(a.iban) }));
  const labels = { group: t("period"), previous: t("previous"), next: t("next"), from: t("from"), to: t("to"), modes: Object.fromEntries(PERIOD_MODES.map((m) => [m, t(`modes.${m}`)])) };
  return html`<section class="ui-card ui-card--pad ui-stack" aria-label=${t("filters")}>
    ${periodPicker({ value: period(), newest: newest(), locale: locale(), labels, onChange: setPeriod })}
    ${accounts.length > 1 ? choiceFilter({ label: t("accounts"), all: t("all"), chosen: f.accounts || [], options: accounts.map((a) => ({ value: a.id, label: a.label })), onChange: (ids) => { setFilter({ accounts: ids.length ? ids : undefined }); render(); } }) : ""}
    ${rows ? html`${choiceFilter({ label: t("kind"), all: t("all"), multi: false, chosen: f.kind ? [f.kind] : [], options: KINDS.map((k) => ({ value: k, label: t(`kinds.${k}`) })), onChange: ([k]) => { setFilter({ kind: k }); render(); } })}` : ""}
    ${rows || tab === "overview" ? choiceFilter({ label: t("category"), all: t("all"), chosen: f.groups || [], options: GROUPS.map((g) => ({ value: g.id, label: t(`group.${g.id}`) })),
      onChange: (ids) => { setFilter({ groups: ids.length ? ids : undefined, category: undefined, merchant: undefined }); render(); } }) : ""}
    ${rows || tab === "overview" ? html`<div class="ui-choice"><span></span><div>${categoryPicker({ id: "filter", value: f.category, groups: true, placeholder: t("allCategories"), clear: t("allCategories"), onPick: (id) => setFilter({ category: id || undefined, groups: undefined, merchant: undefined }) })}</div></div>` : ""}
    ${rows || tab === "overview" ? html`<form class="filters cluster cluster--end" @submit=${(e) => e.preventDefault()}>
      ${field(t("search"), html`<input type="search" placeholder=${t("searchHint")} maxlength="80" .value=${live(f.q || "")} @input=${(e) => setFilter({ q: e.target.value }, 300)}>`)}
      ${rows ? html`${field(t("min"), html`<input type="text" inputmode="decimal" size="8" .value=${live(euros(f.min))} @change=${(e) => setFilter({ min: cents(e.target.value) })}>`)}${field(t("max"), html`<input type="text" inputmode="decimal" size="8" .value=${live(euros(f.max))} @change=${(e) => setFilter({ max: cents(e.target.value) })}>`)}` : ""}
      ${f.merchant ? html`<button class="chip chip--pill" type="button" title=${t("clear")} @click=${() => setFilter({ merchant: undefined })}>${t("merchant")}: <span data-no-translate>${f.merchant}</span> ×</button>` : ""}
      ${rows ? html`<label class="check"><input type="checkbox" .checked=${!!f.sub} @change=${() => setFilter({ sub: f.sub ? undefined : true })}> ${t("subscriptionsOnly")}</label>` : ""}
      <button class="btn btn--ghost" type="button" @click=${() => { state.filter = {}; state.page = 0; load(); }}>${t("clear")}</button>
    </form>` : ""}
  </section>`;
}

function render() {
  const app = $("#app");
  const tab = state.tab;
  const body = tab === "import" ? importing.view(go)
    : !data ? "" : tab === "overview" ? overview.view(data, go) : tab === "transactions" ? transactions.view(data, go)
    : tab === "paybacks" ? paybacks.view(data, go) : tab === "review" ? lists.reviewView(data, go) : tab === "fixed" ? fixed.view(data, go) : tab === "budget" ? budget.view(data) : tab === "payslips" ? payslips.view(data, go) : tab === "fuel" ? fuel.view(data, go) : tab === "letters" ? letters.view(data, go) : lists.recurringView(data, go);
  // one wrapper: the page reads top to bottom and its sections are not rearranged into columns
  draw(html`<div class="stack">
    ${pageTabsView(TABS.filter((id) => !FEATURE_TABS.includes(id) || state.features.includes(id)).map((id) => ({ id, text: t(`tabs.${id}`) })), tab, (id) => { state.tab = id; state.open = null; state.page = 0; data = null; importing.reset(); payslips.reset(); fuel.reset(); letters.reset(); load(); }, { label: t("title") })}
    ${state.profile === state.demo ? html`<section class="ui-card ui-card--pad"><p>${t("demoNote")} <button class="btn btn--sm" type="button" @click=${() => goProfile("main")}>${t("startOwn")}</button></p></section>` : ""}

    ${["import", "paybacks", "budget", "payslips", "fuel", "letters"].includes(tab) ? "" : filters()}
    ${busy ? loadingState({ label: t("loading") }) : ""}
    ${body}</div>`, app);
}

function goProfile(name) { const u = new URL(location.href); u.searchParams.set("profile", name); location.href = u.href; }

async function start() {
  initFeedback?.();
  const info = await fetch("/api/profiles").then((r) => r.json());
  state.demo = info.demo;
  state.features = info.features ?? [];
  const asked = new URLSearchParams(location.search).get("profile");
  state.profile = asked && (asked === "main" || info.profiles.includes(asked)) ? asked : info.default;
  const pick = $("#profile-pick");
  const names = [...new Set([...info.profiles, state.profile])];
  fresh(html`${names.map((n) => html`<option value=${n} ?selected=${n === state.profile}>${n}</option>`)}`, pick);
  pick.addEventListener("change", () => goProfile(pick.value));
  $("#profile-new").addEventListener("click", async () => {
    const name = await ask({ title: t("newProfile"), text: t("profileText"), cancel: t("cancel"), input: { label: t("name"), value: "", placeholder: "jane" } });
    if (!name) return;
    const r = await fetch("/api/profiles", { method: "POST", headers: HDR, body: JSON.stringify({ name: String(name) }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) goProfile(j.name); else toast(j.error || "HTTP " + r.status, { tone: "warn" });
  });
  hubNames(() => state.profile).then((n) => { state.hubCats = n.categories; render(); });
  applyStatic(t);
  addEventListener("suite:prefs", () => { applyStatic(t); document.title = t("title"); render(); });
  document.title = t("title");
  await load();
}
start().catch((e) => showPageError(e, { message: t("couldNotLoad") }));
