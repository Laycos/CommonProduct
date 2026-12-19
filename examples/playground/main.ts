/**
 * Playground: CommonProducts on CommonBase LOCAL (browser storage), demo mode.
 * Real sales are blocked by the SDK (NON_AUTHORITATIVE_STORE).
 */
import { createCommonBase } from "@n4a/commonbase";
import {
  bindCommonBaseLocal,
  CommonDirectoryProvider,
  createCommonProducts,
  isProductError,
  type CommonProducts,
  type DirectorySuggestion,
  type ResolveResult,
} from "../../src/index.js";
import { BrowserPrintAdapter, CameraScanner, HidScanner, LABEL_TEMPLATES, renderLabelDocument, renderLabelSvg } from "../../src/browser/index.js";

const APP = "cp-playground";
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const log = (msg: string) => {
  const el = $("log");
  el.textContent = `${new Date().toLocaleTimeString()}  ${msg}\n` + el.textContent;
};
const k = (p: string) => `${p}-${crypto.randomUUID()}`;

const client = createCommonBase({ appId: APP });
await client.init();
const base = bindCommonBaseLocal(client, { label: "playground-local" });
const ctx = { appId: APP, tenantId: "demo", dataSpaceId: "demo-shop", actorId: "demo-user", roles: ["manager" as const], grants: [{ dataSpaceId: "n4a-directory", scopes: ["directory:read" as const] }] };
const directory = new CommonDirectoryProvider(base, "n4a-directory");
const cp: CommonProducts = createCommonProducts({ base, mode: "demo", context: ctx, directories: [directory], currencies: { EUR: 2 } });
cp.events.subscribe((e) => log(`${e.type} ${e.aggregateType}:${e.aggregateId.slice(0, 14)}`));

// ---------------------------------------------------------------- seed (idempotent)
let siteId = "";
let storeLoc = "";
async function seed() {
  const sites = await cp.inventory.listSites();
  if (sites.length) {
    siteId = sites[0]!.id;
    storeLoc = (await cp.inventory.listLocations(siteId)).find((l) => l.code === "STORE")!.id;
    return;
  }
  const site = await cp.inventory.createSite({ code: "DEMO", name: "Magasin démo", currency: "EUR", channels: ["POS"] }, { idempotencyKey: "seed-site-v1" });
  siteId = site.id;
  storeLoc = (await cp.inventory.createLocation({ siteId, code: "STORE", name: "Surface de vente", type: "STORE" }, { idempotencyKey: "seed-loc-v1" })).id;
  const book = await cp.pricing.createPricebook({ name: "Standard EUR", currency: "EUR", isStandard: true, priority: 0 }, { idempotencyKey: "seed-book-v1" });
  const items = [
    { sku: "HUILE-5W30-5L", name: "Huile moteur 5W30 5 L", ean: "4006381333931", price: "39.90", stock: "8", cost: "21.50" },
    { sku: "FILTRE-HUILE-A12", name: "Filtre à huile A12", ean: "5901234123457", price: "12.50", stock: "3", cost: "5.10" },
    { sku: "ESSUIE-GLACE-60", name: "Balai essuie-glace 60 cm", ean: null, price: "18.00", stock: "5", cost: "7.00" },
  ];
  for (const it of items) {
    const r = await cp.catalog.createProduct({ name: it.name, variants: [{ sku: it.sku, reorderPoint: "2" }] }, { idempotencyKey: `seed-p-${it.sku}` });
    const v = r.variants[0]!;
    if (it.ean) await cp.barcode.add({ variantId: v.id, code: it.ean, role: "PRIMARY", primary: true }, { idempotencyKey: `seed-bc-${it.sku}` });
    else await cp.barcode.generateInternalCode(v.id, { idempotencyKey: `seed-int-${it.sku}` });
    await cp.catalog.transition(r.product.id, "ACTIVE", { idempotencyKey: `seed-act-${it.sku}` });
    await cp.pricing.addEntry({ pricebookId: book.id, variantId: v.id, price: it.price, maxDiscountPercent: "10" }, { idempotencyKey: `seed-pr-${it.sku}` });
    await cp.inventory.receive({ siteId, locationId: storeLoc, receiptRef: `INIT-${it.sku}`, lines: [{ variantId: v.id, quantity: it.stock, unitCost: it.cost }] }, { idempotencyKey: `seed-rcv-${it.sku}` });
  }
  // the "common directory" (annuaire commun) is another data space, readable through an explicit grant
  const curator = createCommonProducts({ base, mode: "demo", context: { ...ctx, dataSpaceId: "n4a-directory", roles: ["catalog_manager"], grants: [] } });
  await curator.directory.publish({ code: "3017620422003", name: "Liquide de refroidissement -25°C 1 L", brand: "Marque X", categoryPath: ["entretien", "liquides"] }, { idempotencyKey: "seed-dir-1" });
}

// ---------------------------------------------------------------- cart
const cart = new Map<string, { variantId: string; label: string; qty: number; price?: string }>();
async function addToCart(variantId: string, label: string) {
  const line = cart.get(variantId) ?? { variantId, label, qty: 0 };
  line.qty += 1; // two scans = two units
  cart.set(variantId, line);
  await renderCart();
}
async function renderCart() {
  const body = $("cart");
  body.innerHTML = "";
  if (!cart.size) {
    $("total").textContent = "";
    return;
  }
  const q = await cp.pricing.quote({ currency: "EUR", channel: "POS", siteId, lines: [...cart.values()].map((l, i) => ({ lineId: `l${i}`, variantId: l.variantId, quantity: String(l.qty) })) });
  [...cart.values()].forEach((l, i) => {
    const ql = q.lines[i]!;
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${esc(l.label)}</td><td class="n">${l.qty}</td><td class="n">${esc(ql.unitPrice)}</td><td><button aria-label="Retirer">−</button></td>`;
    tr.querySelector("button")!.onclick = async () => {
      l.qty -= 1;
      if (l.qty <= 0) cart.delete(l.variantId);
      await renderCart();
    };
    body.appendChild(tr);
  });
  $("total").textContent = `Total ${q.totals.gross} € TTC`;
}

// ---------------------------------------------------------------- scan handling
async function onCode(raw: string) {
  $("unknown").innerHTML = "";
  let r: ResolveResult;
  try {
    r = await cp.barcode.resolve({ code: raw, purpose: "SALE" });
  } catch (e) {
    return void log(`erreur ${isProductError(e) ? e.code : String(e)}`);
  }
  log(`scan ${raw} → ${r.status} (${r.searched.map((s) => `${s.source}:${s.outcome}`).join(", ")})`);
  if (r.status === "RESOLVED" && r.match) {
    if (r.match.sellable === false) return void ($("unknown").innerHTML = `<p class="err">Produit trouvé dans un espace partagé, non vendable ici.</p>`);
    return addToCart(r.match.variantId, `${r.match.sku} — ${r.match.name ?? ""}`);
  }
  if (r.status === "AMBIGUOUS") return void ($("unknown").innerHTML = `<p class="err">Code ambigu : ${r.candidates?.length} articles. Choisissez manuellement.</p>`);
  if (r.status === "INVALID") return void ($("unknown").innerHTML = `<p class="err">Code illisible ou invalide.</p>`);
  showUnknown(raw, r.suggestions);
}

function showUnknown(raw: string, suggestions: DirectorySuggestion[]) {
  const s = suggestions[0];
  const box = $("unknown");
  box.innerHTML = `<p><strong>Code inconnu</strong> ${esc(raw)} — jamais créé ni vendu automatiquement.</p>
    ${s ? `<p class="muted">Suggestion (non contractuelle) de ${esc(s.provider)} : <strong>${esc(s.name ?? "")}</strong> ${esc(s.brand ?? "")}</p>` : `<p class="muted">Aucune suggestion dans les annuaires consultés.</p>`}
    <div class="row"><input id="draft-sku" placeholder="SKU" /><input id="draft-name" placeholder="Nom" value="${esc(s?.name ?? "")}" /><button id="draft">Créer un brouillon</button></div>`;
  $("draft").onclick = async () => {
    try {
      const d = await cp.barcode.createDraftFromScan({ code: raw, sku: $<HTMLInputElement>("draft-sku").value.trim(), name: $<HTMLInputElement>("draft-name").value.trim(), ...(s ? { suggestion: s } : {}) }, { idempotencyKey: k("draft") });
      box.innerHTML = `<p class="ok">Brouillon ${esc(d.variants[0]!.sku)} créé (sans prix ni stock). À compléter puis activer avant toute vente.</p>`;
      await renderStock();
    } catch (e) {
      box.insertAdjacentHTML("beforeend", `<p class="err">${esc(isProductError(e) ? `${e.code} — ${e.userMessage}` : String(e))}</p>`);
    }
  };
}

const hid = new HidScanner({ onScan: (e) => void onCode(e.raw) });
hid.attachToField($<HTMLInputElement>("scan"));

let cam: CameraScanner | null = null;
$("cam").onclick = async () => {
  const video = $<HTMLVideoElement>("video");
  if (cam) {
    cam.stop();
    cam = null;
    video.style.display = "none";
    $("cam").textContent = "Caméra";
    return;
  }
  video.style.display = "block";
  cam = new CameraScanner({ video, onScan: (e) => void onCode(e.raw), onError: (e) => log(`caméra : ${e.code} ${e.message}`) });
  try {
    await cam.start();
    $("cam").textContent = "Arrêter la caméra";
  } catch {
    cam = null;
    video.style.display = "none";
  }
};

$("pay").onclick = async () => {
  if (!cart.size) return;
  const msg = $("sale-msg");
  try {
    const lines = [...cart.values()].map((l, i) => ({ lineId: `l${i}`, variantId: l.variantId, quantity: String(l.qty) }));
    const q = await cp.pricing.quote({ currency: "EUR", channel: "POS", siteId, lines });
    const sale = await cp.sales.commit({ quoteId: q.quoteId, quoteVersion: q.quoteVersion, siteId, channel: "POS", lines: lines.map((l) => ({ quoteLineId: l.lineId })) }, { idempotencyKey: k("sale") });
    msg.innerHTML = `<p class="ok">Vente DÉMO ${esc(sale.id)} — ${esc(sale.totals.gross)} €. (isDemo = ${sale.isDemo})</p>`;
    cart.clear();
    await renderCart();
    await renderStock();
  } catch (e) {
    msg.innerHTML = `<p class="err">${esc(isProductError(e) ? `${e.code} — ${e.userMessage}` : String(e))}</p>`;
  }
};
$("clear").onclick = async () => {
  cart.clear();
  await renderCart();
};

// ---------------------------------------------------------------- stock & labels
async function renderStock() {
  const products = (await cp.catalog.listProducts({ limit: 200 })).items;
  const body = $("stock");
  body.innerHTML = "";
  const sel = $<HTMLSelectElement>("label-item");
  const prev = sel.value;
  sel.innerHTML = "";
  for (const p of products) {
    const full = await cp.catalog.getProduct(p.id);
    for (const v of full?.variants ?? []) {
      const [a] = await cp.inventory.checkAvailability({ siteId, lines: [{ variantId: v.id }] });
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${esc(v.sku)}</td><td>${esc(p.name)} <span class="muted">${esc(p.state)}</span></td><td class="n">${esc(a?.available ?? "0")}</td><td class="n">${esc(a?.reserved ?? "0")}</td><td></td>`;
      body.appendChild(tr);
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = `${v.sku} — ${p.name}`;
      sel.appendChild(opt);
    }
  }
  if (prev) sel.value = prev;
  await renderLabel();
}

async function labelData() {
  const variantId = $<HTMLSelectElement>("label-item").value;
  if (!variantId) return null;
  const v = (await cp.catalog.getVariant(variantId))!;
  const p = (await cp.catalog.getProduct(v.productId))!.product;
  const codes = await cp.barcode.listForVariant(v.id);
  const code = codes.find((c) => c.primary) ?? codes[0];
  if (!code) return null;
  let price: string | undefined;
  try {
    price = (await cp.pricing.quote({ currency: "EUR", channel: "POS", siteId, lines: [{ variantId, quantity: "1" }] })).lines[0]!.gross;
  } catch {
    price = undefined;
  }
  return { name: p.name, sku: v.sku, code: code.normalized, ...(price ? { price, currency: "€" } : {}) };
}
async function renderLabel() {
  const d = await labelData();
  const t = LABEL_TEMPLATES[$<HTMLSelectElement>("label-tpl").value]!;
  $("label").innerHTML = d ? renderLabelSvg(d, t) : `<p class="muted">Aucun code-barres pour cet article.</p>`;
}
$("label-item").onchange = () => void renderLabel();
$("label-tpl").onchange = () => void renderLabel();
$("print").onclick = async () => {
  const d = await labelData();
  if (!d) return;
  const tplId = $<HTMLSelectElement>("label-tpl").value;
  const t = LABEL_TEMPLATES[tplId]!;
  await new BrowserPrintAdapter().print(renderLabelDocument([d], t, tplId === "a4_3x8" ? { sheet: { columns: 3, rows: 8 } } : {}));
};

$("receive").onclick = async () => {
  const products = (await cp.catalog.listProducts({ state: "ACTIVE" })).items;
  const lines = [];
  for (const p of products) for (const v of (await cp.catalog.getProduct(p.id))?.variants ?? []) if (v.stockTracked) lines.push({ variantId: v.id, quantity: "5" });
  if (lines.length) await cp.inventory.receive({ siteId, locationId: storeLoc, receiptRef: `BL-${Date.now()}`, lines }, { idempotencyKey: k("rcv") });
  await renderStock();
};
$("reset").onclick = () => {
  if (!confirm("Effacer toutes les données de démo de ce navigateur ?")) return;
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key && key.includes(APP)) localStorage.removeItem(key);
  }
  location.reload();
};

await seed();
await renderStock();
$("scan").focus();
log("prêt — mode démo");
