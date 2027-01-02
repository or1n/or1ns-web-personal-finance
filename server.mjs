// Finance: local server. Serves the page and keeps one SQLite file per profile in the userdata folder (PersonalSuite/finance).
// Makes no outside request of any kind: transaction data never leaves this PC.
import { PROFILE_RE } from "../../shared/node/profile-store.mjs";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serveAppFile } from "../../shared/node/asset-links.mjs";
import { shield } from "../../shared/node/guard.mjs";
import { logUnexpected } from "../../shared/node/log.mjs";
import { guard, isSharedAsset, readJson, send, serveFile } from "../../shared/node/http.mjs";
import { startMirror, storageRoutes } from "../../shared/node/userdir.mjs";
import { createStore } from "./lib/db.mjs";
import { demoCostCsv, demoCsv, demoEmployerCsv } from "./lib/demo.mjs";
import { commit, upgrade } from "./lib/importer.mjs";
import { loadLookup } from "./lib/lookup.mjs";
import { loadOwn, useOwn } from "./lib/own.mjs";
import { createRoutes, DEMO } from "./lib/routes.mjs";
import { appData, appFolder, appStore, hasFeature, instance, instancePort, personalEnv, sourceRoot } from "../../shared/node/instance.mjs";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const SHARED = resolve(ROOT, "..", "..", "shared");
const DATA = appData("finance");
const STORE = appStore("finance", DATA); startMirror(STORE);
const PORT = instancePort();   // the Personal suite's port (one port per suite)
const HEADER = "x-finance-app";

if (hasFeature("lookup")) loadLookup(join(ROOT, "data", "merchants.json"));   // looked-up merchant names: the owner's data, not in git
useOwn(loadOwn(DATA));   // your employer and own words: rules.json in the data folder
export const store = createStore(DATA, upgrade);
async function profiles() {
  const dirs = await readdir(join(DATA, "profiles"), { withFileTypes: true }).catch(() => []);
  return ["main", ...dirs.filter((d) => d.isDirectory() && PROFILE_RE.test(d.name)).map((d) => d.name).sort()];
}
// The example profile is made once, on the first API call, from a synthetic export through the real import.
// Examples added later have their own sequence numbers: importing them again adds nothing.
let demoReady = false;
function ensureDemo() {
  if (demoReady) return;
  if (!existsSync(store.fileOf(DEMO))) commit(store.db(DEMO), demoCsv());
  commit(store.db(DEMO), demoEmployerCsv());
  commit(store.db(DEMO), demoCostCsv());
  demoReady = true;
}

export const { table: apiRoutes, api } = createRoutes({ send, store, profiles, dataDir: DATA, lettersDir: personalEnv("FINANCE_LETTERS_DIR") || join(sourceRoot(), "berichtenbox"), documentsDir: personalEnv("FINANCE_DOCUMENTS_DIR") || sourceRoot(), archiveDir: appFolder("documents"), features: instance().features });

export const handler = async (req, res) => {
  if (shield(req, res)) return;
  try {
    const blocked = guard(req, { port: PORT, header: HEADER });
    if (blocked) return send(res, 403, { error: blocked });
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/api/storage") && await storageRoutes(req, res, url.pathname, STORE, { send: (r, st, b) => send(r, st, b), readJson })) return;
    if (url.pathname.startsWith("/api/")) { ensureDemo(); return await api(req, res, url); }
    if (url.pathname.startsWith("/shared/")) {
      const rel = decodeURIComponent(url.pathname.slice("/shared/".length));
      if (!isSharedAsset(rel)) return send(res, 403, "Forbidden", "text/plain; charset=utf-8");
      return await serveFile(res, SHARED, rel);
    }
    let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (!rel || rel.endsWith("/")) rel += "index.html";
    if (/^(data|lib|tests)\//i.test(rel) || /^package(-lock)?\.json$/i.test(rel) || /^server\.mjs$/i.test(rel)) return send(res, 403, "Forbidden", "text/plain; charset=utf-8");
    return await serveAppFile(req, res, ROOT, rel, SHARED);
  } catch (e) {
    if (!e.status) logUnexpected(req, "finance", e);
    return send(res, e.status || 500, { error: e.status ? e.message : "Something went wrong" });
  }
};
// run on its own, or mounted by the personal suite server (one port for every personal app)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log("Finance runs inside the Personal suite: start personal/tray/Start Personal.cmd, then open http://localhost:" + PORT + "/finance/");
  process.exit(1);
}
