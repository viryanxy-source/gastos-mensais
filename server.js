// Gastos Mensais — servidor standalone (Node, sem dependências).
// © Victor Ryan Severino de Morais. Todos os direitos reservados.
//
// Serve o build do espaço Muse gastos-mensais (public/) e implementa as actions
// com persistência em arquivo JSON local (data/gastos.json, ou
// $DATA_DIR/gastos.json). Sem banco externo e sem login: é um app pessoal
// de um usuário só — quem tiver o link vê e edita os lançamentos.
//
// SINCRONIZAÇÃO COM A LISTA DE COMPRAS: o servidor do Gastos busca as
// compras finalizadas no servidor standalone da Lista (MyList,
// mylist-iskk.onrender.com, API pública sem login igual à daqui) e importa
// como gasto de Mercado com o mercado marcado, sem duplicar, sem
// ressuscitar lançamento apagado e sem sobrescrever edição manual.
// Acontece ao abrir o app e no botão "Sincronizar agora". Se o servidor da
// Lista estiver dormindo ou fora do ar, responde aviso amigável e nada
// trava. LISTA_COMPRAS_URL muda o endereço (testes).
import { createServer } from "node:http";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8787);
const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const DATA_DIR = process.env.DATA_DIR || join(ROOT, "data");
const DATA_FILE = join(DATA_DIR, "gastos.json");
const LISTA_URL = (process.env.LISTA_COMPRAS_URL || "https://mylist-iskk.onrender.com").replace(/\/+$/, "");
const MAX_RECEIPT_CHARS = 700_000; // data URL comprimida no aparelho (~500 KB)

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

// ---------- estado persistido (migração aditiva: campo novo nasce vazio) ----------
function emptyState() {
  return {
    nextId: 1,
    nextTemplateId: 1,
    // {id,type,description,category,amountCents,date,fixed,source,sourceRef,
    //  edited,note,market,installmentGroup,installmentIndex,installmentTotal,receipt}
    transactions: [],
    goals: [], // {category,limitCents}
    templates: [], // {id,name,type,description,category,amountCents,fixed,market}
    sync: { lastSyncAt: null, pendingSince: null, lastResult: "" },
    deletedSources: [], // sourceRefs apagados: sincronização não ressuscita
  };
}

let state = emptyState();
let writeChain = Promise.resolve();

async function loadState() {
  try {
    const raw = await readFile(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    state = { ...emptyState(), ...parsed };
    if (!Array.isArray(state.transactions)) state.transactions = [];
    if (!Array.isArray(state.goals)) state.goals = [];
    if (!Array.isArray(state.templates)) state.templates = [];
    if (!Array.isArray(state.deletedSources)) state.deletedSources = [];
    if (!state.sync || typeof state.sync !== "object") state.sync = emptyState().sync;
    for (const t of state.transactions) {
      if (t.market === undefined) t.market = null;
      if (t.installmentGroup === undefined) t.installmentGroup = null;
      if (t.installmentIndex === undefined) t.installmentIndex = null;
      if (t.installmentTotal === undefined) t.installmentTotal = null;
      if (t.receipt === undefined) t.receipt = null;
      if (t.paid === undefined) t.paid = true;
      if (t.fixedGroup === undefined) t.fixedGroup = null;
    }
    const maxId = state.transactions.reduce((m, t) => Math.max(m, t.id || 0), 0);
    if (!Number.isInteger(state.nextId) || state.nextId <= maxId) state.nextId = maxId + 1;
    const maxTpl = state.templates.reduce((m, t) => Math.max(m, t.id || 0), 0);
    if (!Number.isInteger(state.nextTemplateId) || state.nextTemplateId <= maxTpl) {
      state.nextTemplateId = maxTpl + 1;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.error("[gastos-mensais] não consegui ler", DATA_FILE, err);
      throw err;
    }
    await persist();
  }
}

function persist() {
  const snapshot = JSON.stringify(state, null, 2);
  writeChain = writeChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${DATA_FILE}.tmp`;
    await writeFile(tmp, snapshot, "utf8");
    await rename(tmp, DATA_FILE);
  });
  return writeChain;
}

// ---------- validação ----------
class ActionError extends Error {}

function fail(message) {
  throw new ActionError(message);
}

function isInt(v) {
  return Number.isInteger(v);
}

function validDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function cleanMarket(v) {
  const market = typeof v === "string" ? v.trim() : "";
  if (market.length > 60) fail("Nome do mercado muito longo.");
  return market || null;
}

function txInput(args) {
  if (!args || typeof args !== "object") fail("Lançamento inválido.");
  const type = args.type;
  if (type !== "in" && type !== "out") fail("Tipo inválido.");
  const description = typeof args.description === "string" ? args.description.trim() : "";
  if (!description) fail("Escreve o que foi.");
  if (description.length > 90) fail("Descrição muito longa.");
  const category =
    typeof args.category === "string" && args.category.trim() ? args.category.trim() : "Outros";
  if (category.length > 40) fail("Categoria muito longa.");
  if (!isInt(args.amountCents) || args.amountCents <= 0) {
    fail("O valor precisa ser maior que zero.");
  }
  if (args.amountCents > 100_000_000) fail("Valor muito alto.");
  if (!validDate(args.date)) fail("Data inválida.");
  const note = typeof args.note === "string" ? args.note.trim() : "";
  if (note.length > 200) fail("Observação muito longa.");
  return {
    type,
    description,
    category,
    amountCents: args.amountCents,
    date: args.date,
    fixed: args.fixed === true,
    paid: typeof args.paid === "boolean" ? args.paid : undefined,
    note,
    market: cleanMarket(args.market),
  };
}

function publicTx(t, { withReceipt = false } = {}) {
  const out = {
    id: t.id,
    type: t.type,
    description: t.description,
    category: t.category,
    amountCents: t.amountCents,
    date: t.date,
    fixed: t.fixed === true,
    source: t.source === "lista-compras" ? "lista-compras" : "manual",
    edited: t.edited === true,
    note: t.note || "",
    market: t.market || null,
    installmentGroup: t.installmentGroup || null,
    installmentIndex: t.installmentIndex ?? null,
    installmentTotal: t.installmentTotal ?? null,
    hasReceipt: Boolean(t.receipt),
    photoUrl: t.receipt || null,
    paid: t.paid !== false,
    fixedSeries: Boolean(t.fixedGroup),
    seriesRef: t.installmentGroup || t.fixedGroup || null,
  };
  if (withReceipt) out.receipt = t.receipt || null;
  return out;
}

function publicTemplate(t) {
  return {
    id: t.id,
    name: t.name,
    type: t.type,
    description: t.description,
    category: t.category,
    amountCents: t.amountCents,
    fixed: t.fixed === true,
    market: t.market || null,
  };
}

function monthRange(month) {
  const [y = 1970, m = 1] = month.split("-").map(Number);
  const start = `${month}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  const prev = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
  return { start, next, prev };
}

// Soma meses prendendo o dia no fim do mês (31/dez + 2 meses = 28/fev).
function addMonthsClamped(dateStr, months) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d, lastDay);
  return `${ny}-${String(nm).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}

function dateInSaoPaulo(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function todaySP() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}
function monthOf(date) { return date.slice(0, 7); }
function addMonthsToMonth(month, n) { return monthOf(addMonthsClamped(`${month}-01`, n)); }
function groupTotals(rows, key) {
  const map = new Map();
  for (const r of rows) {
    if (r.type !== "out") continue;
    const k = key(r);
    map.set(k, (map.get(k) ?? 0) + r.amountCents);
  }
  return [...map.entries()].map(([name, totalCents]) => ({ name, totalCents }))
    .sort((a, b) => b.totalCents - a.totalCents);
}
// Gasto fixo repete todo mês: gera ocorrências que faltam até o mês pedido
// (teto de 12 meses à frente de hoje). Ocorrência apagada/destacada tem
// registro em deletedSources e nunca ressuscita.
function ensureFixedOccurrences(throughMonth, cap = true) {
  const today = todaySP();
  const capMonth = addMonthsToMonth(monthOf(today), 12);
  const endMonth = cap && throughMonth > capMonth ? capMonth : throughMonth;
  const groups = new Map();
  for (const r of state.transactions) {
    if (r.type !== "out" || r.fixed !== true || !r.fixedGroup) continue;
    const list = groups.get(r.fixedGroup) ?? [];
    list.push(r);
    groups.set(r.fixedGroup, list);
  }
  let created = 0;
  for (const [group, list] of groups) {
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
    const template = sorted[sorted.length - 1];
    const existingMonths = new Set(sorted.map((r) => monthOf(r.date)));
    const day = Number(template.date.split("-")[2] ?? 1);
    let cursor = addMonthsToMonth(monthOf(sorted[0].date), 1);
    while (cursor <= endMonth) {
      if (!existingMonths.has(cursor)) {
        const [y = 1970, m = 1] = cursor.split("-").map(Number);
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const date = `${cursor}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
        if (!state.deletedSources.includes(`fixed-${group}-${date}`)) {
          state.transactions.push({
            id: state.nextId++, type: "out", description: template.description,
            category: template.category, amountCents: template.amountCents, date,
            fixed: true, fixedGroup: group, note: template.note || "",
            market: template.market || null, source: "manual", sourceRef: null,
            edited: false, installmentGroup: null, installmentIndex: null,
            installmentTotal: null, receipt: null, paid: date > today ? false : true,
          });
          created++;
        }
      }
      cursor = addMonthsToMonth(cursor, 1);
    }
  }
  return created;
}

// Importa compras da Lista: sem duplicar (sourceRef), sem ressuscitar
// apagado, sem sobrescrever edição manual. Mercado acompanha a compra.
function importPurchases(purchases) {
  const byRef = new Map(
    state.transactions
      .filter((t) => t.source === "lista-compras" && t.sourceRef)
      .map((t) => [t.sourceRef, t]),
  );
  const dead = new Set(state.deletedSources);
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  for (const p of purchases) {
    if (p.totalCents <= 0 || dead.has(p.sourceRef)) {
      skipped++;
      continue;
    }
    const found = byRef.get(p.sourceRef);
    if (!found) {
      const tx = {
        id: state.nextId++,
        type: "out",
        description:
          p.itemCount > 0
            ? `Mercado · ${p.itemCount} ${p.itemCount === 1 ? "item" : "itens"}`
            : "Mercado",
        category: "Mercado",
        amountCents: p.totalCents,
        date: p.date,
        fixed: false,
        source: "lista-compras",
        sourceRef: p.sourceRef,
        edited: false,
        note: "Veio da Lista de Compras",
        market: p.market || null,
        installmentGroup: null,
        installmentIndex: null,
        installmentTotal: null,
        receipt: null,
        paid: true,
        fixedGroup: null,
      };
      state.transactions.push(tx);
      byRef.set(p.sourceRef, tx);
      imported++;
    } else if (
      found.edited !== true &&
      (found.amountCents !== p.totalCents || found.date !== p.date || (found.market || null) !== (p.market || null))
    ) {
      found.amountCents = p.totalCents;
      found.date = p.date;
      found.market = p.market || null;
      updated++;
    } else {
      skipped++;
    }
  }
  return { imported, updated, skipped };
}

async function syncWithLista() {
  let data;
  try {
    const res = await fetch(`${LISTA_URL}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "getState", args: {} }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = (await res.json())?.data;
  } catch {
    return {
      started: false,
      message:
        "Não consegui falar com a Lista de Compras agora (o servidor dela pode estar dormindo). Tenta de novo em instantes — nada foi perdido.",
    };
  }
  const purchases = Array.isArray(data?.purchases) ? data.purchases : [];
  const mapped = [];
  for (const p of purchases.slice(0, 200)) {
    if (!isInt(p?.id) || !isInt(p.totalCents) || p.totalCents < 0 || p.totalCents > 100_000_000) continue;
    const date = dateInSaoPaulo(p.createdAt);
    if (!date || !validDate(date)) continue;
    mapped.push({
      // id + createdAt: se o servidor da Lista resetar e reusar ids, a
      // compra nova não colide com a antiga já importada.
      sourceRef: `lista:${p.id}:${p.createdAt}`,
      totalCents: p.totalCents,
      itemCount: isInt(p.itemCount) ? p.itemCount : 0,
      date,
      market: typeof p.marketName === "string" && p.marketName.trim() ? p.marketName.trim().slice(0, 60) : null,
    });
  }
  const result = importPurchases(mapped);
  state.sync.lastSyncAt = new Date().toISOString();
  state.sync.pendingSince = null;
  state.sync.lastResult =
    result.imported > 0
      ? `${result.imported} ${result.imported === 1 ? "compra nova entrou" : "compras novas entraram"}`
      : "Nenhuma compra nova";
  await persist();
  return {
    started: true,
    ...result,
    message:
      result.imported > 0
        ? state.sync.lastResult
        : "Tudo em dia — nenhuma compra nova na Lista.",
  };
}

function txDatePaid(input, i) {
  return addMonthsClamped(input.date, i) > todaySP() ? false : true;
}

// ---------- actions ----------
const actions = {
  async getMonth(args) {
    const month = args?.month;
    if (typeof month !== "string" || !/^\d{4}-\d{2}$/.test(month)) fail("Mês inválido.");
    if (ensureFixedOccurrences(month) > 0) await persist();
    const { start, next, prev } = monthRange(month);
    const rows = state.transactions
      .filter((t) => t.date >= start && t.date < next)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
    const prevRows = state.transactions
      .filter((t) => t.date >= prev && t.date < start)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
    const markets = [...new Set(state.transactions.map((t) => t.market).filter(Boolean))].sort((a, b) =>
      a.localeCompare(b),
    );
    return {
      transactions: rows.map((t) => publicTx(t)),
      prevTransactions: prevRows.map((t) => publicTx(t)),
      prevByCategory: groupTotals(prevRows, (r) => r.category),
      prevByMarket: groupTotals(
        prevRows.filter((r) => r.market || r.category === "Mercado"),
        (r) => r.market ?? "Mercado sem nome",
      ),
      lastExpense: (() => {
        const today = todaySP();
        const last = [...state.transactions]
          .filter((t) => t.type === "out" && !t.installmentGroup && t.date <= today)
          .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id))[0];
        return last ? publicTx(last) : null;
      })(),
      prevInCents: prevRows.filter((t) => t.type === "in").reduce((s, t) => s + t.amountCents, 0),
      prevOutCents: prevRows.filter((t) => t.type === "out").reduce((s, t) => s + t.amountCents, 0),
      goals: [...state.goals]
        .sort((a, b) => a.category.localeCompare(b.category))
        .map((g) => ({ category: g.category, limitCents: g.limitCents })),
      templates: [...state.templates].sort((a, b) => a.id - b.id).map(publicTemplate),
      markets,
      sync: {
        lastSyncAt: state.sync.lastSyncAt ?? null,
        pendingSince: null,
        lastResult: state.sync.lastResult || "",
      },
      importedCount: state.transactions.filter((t) => t.source === "lista-compras").length,
    };
  },

  async addTransaction(args) {
    const input = txInput(args);
    const installments = args?.installments == null ? 1 : args.installments;
    if (!isInt(installments) || installments < 1 || installments > 60) fail("Parcelas inválidas.");
    if (installments === 1 || input.type !== "out") {
      const fixedGroup = input.type === "out" && input.fixed
        ? `fixed-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` : null;
      const tx = {
        id: state.nextId++,
        ...input,
        fixed: Boolean(fixedGroup),
        fixedGroup,
        paid: input.paid ?? !(input.type === "out" && input.date > todaySP()),
        source: "manual",
        sourceRef: null,
        edited: false,
        installmentGroup: null,
        installmentIndex: null,
        installmentTotal: null,
        receipt: null,
      };
      state.transactions.push(tx);
      if (fixedGroup) ensureFixedOccurrences(addMonthsToMonth(monthOf(input.date), 11), false);
      await persist();
      return { id: tx.id, ids: [tx.id], count: 1 };
    }
    // Parcelas: total conferindo centavo a centavo (resto nas primeiras),
    // cada uma no seu mês com o dia preso no fim do mês.
    const group = `parc-${Date.now().toString(36)}-${state.nextId}`;
    const base = Math.floor(input.amountCents / installments);
    const remainder = input.amountCents - base * installments;
    const ids = [];
    for (let i = 0; i < installments; i++) {
      const tx = {
        id: state.nextId++,
        ...input,
        amountCents: base + (i < remainder ? 1 : 0),
        date: addMonthsClamped(input.date, i),
        source: "manual",
        sourceRef: null,
        edited: false,
        installmentGroup: group,
        installmentIndex: i + 1,
        installmentTotal: installments,
        receipt: null,
        paid: txDatePaid(input, i),
        fixedGroup: null,
      };
      state.transactions.push(tx);
      ids.push(tx.id);
    }
    await persist();
    return { id: ids[0], ids, count: ids.length };
  },

  async updateTransaction(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const input = txInput(args);
    const tx = state.transactions.find((t) => t.id === args.id);
    if (!tx) fail("Esse lançamento não existe mais.");
    const isFixedSeries = Boolean(tx.fixedGroup) && !tx.installmentGroup;
    const patch = {
      type: input.type, description: input.description, category: input.category,
      amountCents: input.amountCents, fixed: input.type === "out" && input.fixed,
      note: input.note, market: input.market, edited: true,
    };
    if (args.scope === "series" && (tx.installmentGroup || tx.fixedGroup)) {
      const day = Number(input.date.split("-")[2] ?? 1);
      for (const t of state.transactions) {
        const same = tx.installmentGroup
          ? t.installmentGroup === tx.installmentGroup
          : t.fixedGroup === tx.fixedGroup;
        if (!same) continue;
        const [y = 1970, m = 1] = t.date.split("-").map(Number);
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        Object.assign(t, patch, {
          date: `${y}-${String(m).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`,
        });
        if (isFixedSeries && !patch.fixed) t.fixedGroup = null;
      }
    } else {
      const detach = isFixedSeries && !patch.fixed;
      const attach = !tx.fixedGroup && !tx.installmentGroup && patch.fixed;
      if (detach && !state.deletedSources.includes(`fixed-${tx.fixedGroup}-${tx.date}`)) {
        state.deletedSources.push(`fixed-${tx.fixedGroup}-${tx.date}`);
      }
      Object.assign(tx, patch, { date: input.date });
      if (detach) tx.fixedGroup = null;
      if (attach) {
        tx.fixedGroup = `fixed-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      }
      if (input.paid != null) tx.paid = input.paid;
      if (attach) ensureFixedOccurrences(addMonthsToMonth(monthOf(input.date), 11), false);
    }
    await persist();
    return { ok: true };
  },

  async deleteTransaction(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const tx = state.transactions.find((t) => t.id === args.id);
    const targets =
      args.scope === "series" && (tx?.installmentGroup || tx?.fixedGroup)
        ? state.transactions.filter((t) =>
            tx.installmentGroup
              ? t.installmentGroup === tx.installmentGroup
              : t.fixedGroup === tx.fixedGroup)
        : tx
          ? [tx]
          : [];
    if (args.scope !== "series" && tx?.fixedGroup) {
      const ref = `fixed-${tx.fixedGroup}-${tx.date}`;
      if (!state.deletedSources.includes(ref)) state.deletedSources.push(ref);
    }
    for (const t of targets) {
      if (t.sourceRef && !state.deletedSources.includes(t.sourceRef)) {
        state.deletedSources.push(t.sourceRef);
      }
    }
    const ids = new Set(targets.map((t) => t.id));
    state.transactions = state.transactions.filter((t) => !ids.has(t.id));
    await persist();
    return { ok: true, deleted: targets.length };
  },

  async setGoal(args) {
    const category = typeof args?.category === "string" ? args.category.trim() : "";
    if (!category || category.length > 40) fail("Categoria inválida.");
    if (args.limitCents == null) {
      state.goals = state.goals.filter((g) => g.category !== category);
    } else {
      if (!isInt(args.limitCents) || args.limitCents <= 0 || args.limitCents > 100_000_000) {
        fail("Meta inválida.");
      }
      const existing = state.goals.find((g) => g.category === category);
      if (existing) existing.limitCents = args.limitCents;
      else state.goals.push({ category, limitCents: args.limitCents });
    }
    await persist();
    return { ok: true };
  },

  // Lançamento rápido: repete o último gasto (mais recente) na data pedida.
  async repeatLastExpense(args) {
    if (!validDate(args?.date)) fail("Data inválida.");
    const last = [...state.transactions]
      .filter((t) => t.type === "out")
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id))[0];
    if (!last) fail("Ainda não tem gasto pra repetir.");
    const tx = {
      id: state.nextId++,
      type: "out",
      description: last.description,
      category: last.category,
      amountCents: last.amountCents,
      date: args.date,
      fixed: last.fixed === true,
      note: "",
      market: last.market || null,
      source: "manual",
      sourceRef: null,
      edited: false,
      installmentGroup: null,
      installmentIndex: null,
      installmentTotal: null,
      receipt: null,
    };
    state.transactions.push(tx);
    await persist();
    return { id: tx.id, description: tx.description, amountCents: tx.amountCents };
  },

  async saveTemplate(args) {
    const name = typeof args?.name === "string" ? args.name.trim() : "";
    if (!name) fail("Dá um nome pro modelo.");
    if (name.length > 40) fail("Nome do modelo muito longo.");
    const input = txInput({ ...args, description: args?.description || name, date: "2000-01-01" });
    const fields = {
      name,
      type: input.type,
      description: input.description,
      category: input.category,
      amountCents: input.amountCents,
      fixed: input.fixed,
      market: input.market,
    };
    if (isInt(args?.id) && args.id > 0) {
      const tpl = state.templates.find((t) => t.id === args.id);
      if (!tpl) fail("Modelo não encontrado.");
      Object.assign(tpl, fields);
      await persist();
      return { id: tpl.id };
    }
    const tpl = { id: state.nextTemplateId++, ...fields };
    state.templates.push(tpl);
    await persist();
    return { id: tpl.id };
  },

  async deleteTemplate(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Modelo inválido.");
    state.templates = state.templates.filter((t) => t.id !== args.id);
    await persist();
    return { ok: true };
  },

  // Lança um modelo na data pedida (dois toques no front).
  async launchTemplate(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Modelo inválido.");
    if (!validDate(args?.date)) fail("Data inválida.");
    const tpl = state.templates.find((t) => t.id === args.id);
    if (!tpl) fail("Modelo não encontrado.");
    const tx = {
      id: state.nextId++,
      type: tpl.type,
      description: tpl.description,
      category: tpl.category,
      amountCents: tpl.amountCents,
      date: args.date,
      fixed: tpl.fixed === true,
      note: "",
      market: tpl.market || null,
      source: "manual",
      sourceRef: null,
      edited: false,
      installmentGroup: null,
      installmentIndex: null,
      installmentTotal: null,
      receipt: null,
    };
    state.transactions.push(tx);
    await persist();
    return { id: tx.id, description: tx.description, amountCents: tx.amountCents };
  },

  async setReceipt(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const dataUrl = typeof args?.dataUrl === "string" ? args.dataUrl : "";
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
      fail("Foto inválida.");
    }
    if (dataUrl.length > MAX_RECEIPT_CHARS) fail("Foto muito grande. Tenta outra.");
    const tx = state.transactions.find((t) => t.id === args.id);
    if (!tx) fail("Lançamento não encontrado.");
    tx.receipt = dataUrl;
    await persist();
    return { ok: true };
  },

  async getReceipt(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const tx = state.transactions.find((t) => t.id === args.id);
    if (!tx) fail("Lançamento não encontrado.");
    return { dataUrl: tx.receipt || null };
  },

  async removeReceipt(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const tx = state.transactions.find((t) => t.id === args.id);
    if (!tx) fail("Lançamento não encontrado.");
    tx.receipt = null;
    await persist();
    return { ok: true };
  },

  // Sincroniza de verdade com a Lista de Compras standalone (ver topo).
  async requestShoppingSync() {
    return syncWithLista();
  },

  // Porta de importação direta (mesma deduplicação), com mercado.
  async importShoppingPurchases(args) {
    const purchases = args?.purchases;
    if (!Array.isArray(purchases) || purchases.length > 200) fail("Compras inválidas.");
    const mapped = purchases.map((p) => {
      const sourceRef = typeof p?.sourceRef === "string" ? p.sourceRef.trim() : "";
      if (
        !sourceRef ||
        sourceRef.length > 120 ||
        !isInt(p.totalCents) ||
        p.totalCents < 0 ||
        p.totalCents > 100_000_000 ||
        !isInt(p.itemCount) ||
        p.itemCount < 0 ||
        p.itemCount > 100000 ||
        !validDate(p.date)
      ) {
        fail("Compra inválida na importação.");
      }
      return {
        sourceRef,
        totalCents: p.totalCents,
        itemCount: p.itemCount,
        date: p.date,
        market: cleanMarket(p.market ?? p.marketName),
      };
    });
    const result = importPurchases(mapped);
    state.sync.lastSyncAt = new Date().toISOString();
    state.sync.pendingSince = null;
    state.sync.lastResult =
      result.imported > 0
        ? `${result.imported} ${result.imported === 1 ? "compra nova entrou" : "compras novas entraram"}`
        : "Nenhuma compra nova";
    await persist();
    return result;
  },

  // Modelos de lançamento rápido (nomes do espaço; saveTemplate segue valendo).
  async addTemplate(args) {
    const name = typeof args?.name === "string" ? args.name.trim() : "";
    if (!name || name.length > 60) fail("Escreve o nome do modelo.");
    if (args.type !== "in" && args.type !== "out" && args.type !== undefined) fail("Tipo inválido.");
    const category = typeof args?.category === "string" && args.category.trim() ? args.category.trim() : "Outros";
    if (category.length > 40) fail("Categoria muito longa.");
    if (!isInt(args?.amountCents) || args.amountCents <= 0 || args.amountCents > 100_000_000) {
      fail("O valor precisa ser maior que zero.");
    }
    const tpl = {
      id: state.nextTemplateId++, name, type: args.type || "out",
      description: name, category, amountCents: args.amountCents, fixed: false, market: null,
    };
    state.templates.push(tpl);
    await persist();
    return { id: tpl.id };
  },

  async updateTemplate(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Modelo inválido.");
    const tpl = state.templates.find((t) => t.id === args.id);
    if (!tpl) fail("Modelo não encontrado.");
    const name = typeof args?.name === "string" ? args.name.trim() : "";
    if (!name || name.length > 60) fail("Escreve o nome do modelo.");
    if (!isInt(args?.amountCents) || args.amountCents <= 0 || args.amountCents > 100_000_000) {
      fail("O valor precisa ser maior que zero.");
    }
    tpl.name = name;
    tpl.description = name;
    if (args.type === "in" || args.type === "out") tpl.type = args.type;
    if (typeof args.category === "string" && args.category.trim()) {
      if (args.category.trim().length > 40) fail("Categoria muito longa.");
      tpl.category = args.category.trim();
    }
    tpl.amountCents = args.amountCents;
    await persist();
    return { ok: true };
  },

  // Foto do comprovante (nomes do espaço; guardada como data URL no JSON).
  async setTransactionPhoto(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const mime = args?.mimeType;
    if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) fail("Foto inválida.");
    const b64 = typeof args?.dataBase64 === "string" ? args.dataBase64 : "";
    if (!b64 || b64.length > 4_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      fail("Essa foto não é válida. Tenta outra.");
    }
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length === 0 || bytes.length > 3_000_000) fail("Essa foto ficou pesada demais. Tenta outra.");
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const isWebp = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (!((mime === "image/jpeg" && isJpeg) || (mime === "image/png" && isPng) || (mime === "image/webp" && isWebp))) {
      fail("Essa foto não é válida. Tenta outra.");
    }
    const tx = state.transactions.find((t) => t.id === args.id);
    if (!tx) fail("Esse lançamento não existe mais.");
    tx.receipt = `data:${mime};base64,${b64}`;
    await persist();
    return { photoUrl: tx.receipt };
  },

  async removeTransactionPhoto(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const tx = state.transactions.find((t) => t.id === args.id);
    if (tx) { tx.receipt = null; await persist(); }
    return { ok: true };
  },

  async markPaid(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const tx = state.transactions.find((t) => t.id === args.id);
    if (tx) { tx.paid = args.paid === true; await persist(); }
    return { ok: true };
  },

  async getAlerts() {
    const today = todaySP();
    if (ensureFixedOccurrences(addMonthsToMonth(monthOf(today), 2)) > 0) await persist();
    const month = today.slice(0, 7);
    const { start, next } = monthRange(month);
    const shiftDays = (days) => {
      const [y = 1970, m = 1, d = 1] = today.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d + days));
      return dt.toISOString().slice(0, 10);
    };
    const items = state.transactions
      .filter((t) => t.type === "out" && t.paid === false && t.date >= shiftDays(-90) && t.date <= shiftDays(60))
      .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)
      .slice(0, 50)
      .map((r) => ({
        id: r.id, description: r.description, category: r.category,
        amountCents: r.amountCents, date: r.date, fixed: r.fixed === true,
        installmentIndex: r.installmentIndex ?? null, installmentTotal: r.installmentTotal ?? null,
      }));
    const spentByCat = new Map();
    for (const r of state.transactions) {
      if (r.type !== "out" || r.date < start || r.date >= next) continue;
      spentByCat.set(r.category, (spentByCat.get(r.category) ?? 0) + r.amountCents);
    }
    return {
      today, month, items,
      goals: [...state.goals].sort((a, b) => a.category.localeCompare(b.category))
        .map((g) => ({ category: g.category, limitCents: g.limitCents, spentCents: spentByCat.get(g.category) ?? 0 })),
    };
  },

  // Restaura backup JSON do próprio app, sem duplicar o que já existe igual.
  async importData(args) {
    const transactions = Array.isArray(args?.transactions) ? args.transactions : null;
    if (!transactions || transactions.length > 5000) fail("Cópia inválida.");
    const goals = Array.isArray(args?.goals) ? args.goals.slice(0, 100) : [];
    const templates = Array.isArray(args?.templates) ? args.templates.slice(0, 500) : [];
    const keyOf = (t) => JSON.stringify([
      t.date, t.type, t.description, t.category, t.amountCents,
      t.market ?? "", t.note ?? "", t.installmentIndex ?? 0,
    ]);
    const seen = new Map();
    for (const r of state.transactions) seen.set(keyOf(r), (seen.get(keyOf(r)) ?? 0) + 1);
    const groupMap = new Map();
    const groupFor = (ref, kind) => {
      if (!ref) return null;
      if (!groupMap.has(ref)) {
        groupMap.set(ref, `${kind}-restore-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
      }
      return groupMap.get(ref);
    };
    let imported = 0;
    let skipped = 0;
    for (const t of transactions) {
      const input = txInput({ ...t, paid: t?.paid });
      const norm = { ...t, ...input, market: input.market, note: input.note };
      const key = keyOf(norm);
      const left = seen.get(key) ?? 0;
      if (left > 0) { seen.set(key, left - 1); skipped++; continue; }
      const isInstallment = Boolean(t.installmentTotal && t.installmentTotal > 1);
      const isFixed = input.type === "out" && input.fixed && !isInstallment;
      state.transactions.push({
        id: state.nextId++, type: input.type, description: input.description,
        category: input.category, amountCents: input.amountCents, date: input.date,
        fixed: isFixed,
        fixedGroup: isFixed ? groupFor(t.seriesRef ?? `fixed-${input.description}-${input.amountCents}`, "fixed") : null,
        note: input.note, market: input.market, source: "manual", sourceRef: null,
        edited: false, paid: t.paid !== false,
        installmentGroup: isInstallment ? groupFor(t.seriesRef ?? `inst-${input.description}-${input.date}`, "inst") : null,
        installmentIndex: isInstallment ? (t.installmentIndex ?? null) : null,
        installmentTotal: isInstallment ? t.installmentTotal : null,
        receipt: null,
      });
      imported++;
    }
    for (const g of goals) {
      const category = typeof g?.category === "string" ? g.category.trim() : "";
      if (!category || category.length > 40 || !isInt(g?.limitCents) || g.limitCents <= 0) continue;
      const found = state.goals.find((x) => x.category === category);
      if (found) found.limitCents = g.limitCents;
      else state.goals.push({ category, limitCents: g.limitCents });
    }
    const tplKeys = new Set(state.templates.map((t) =>
      JSON.stringify([t.name, t.type, t.category, t.amountCents])));
    for (const t of templates) {
      const name = typeof t?.name === "string" ? t.name.trim() : "";
      if (!name || !isInt(t?.amountCents) || t.amountCents <= 0) continue;
      const tpl = {
        name, type: t.type === "in" ? "in" : "out",
        category: typeof t.category === "string" && t.category.trim() ? t.category.trim() : "Outros",
        amountCents: t.amountCents,
      };
      const key = JSON.stringify([tpl.name, tpl.type, tpl.category, tpl.amountCents]);
      if (tplKeys.has(key)) continue;
      tplKeys.add(key);
      state.templates.push({ id: state.nextTemplateId++, description: name, fixed: false, market: null, ...tpl });
    }
    await persist();
    return { imported, skipped };
  },

  async exportData() {
    const rows = [...state.transactions].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id,
    );
    return {
      transactions: rows.map((t) => publicTx(t, { withReceipt: true })),
      goals: [...state.goals]
        .sort((a, b) => a.category.localeCompare(b.category))
        .map((g) => ({ category: g.category, limitCents: g.limitCents })),
      templates: [...state.templates].sort((a, b) => a.id - b.id).map(publicTemplate),
    };
  },
};

// ---------- HTTP ----------
function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function sendFile(res, filePath) {
  // Logo guardada como texto base64 (public/logo.webp.b64): o push pro
  // GitHub é UTF-8, binário não sobe. Servida como image/webp.
  const data = filePath.endsWith(".webp")
    ? Buffer.from((await readFile(`${filePath}.b64`, "utf8")).replace(/\s+/g, ""), "base64")
    : await readFile(filePath);
  const ext = extname(filePath).toLowerCase();
  const isAsset = filePath.includes(`${join("public", "assets")}`);
  res.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    "cache-control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === "/health") {
      return sendJson(res, 200, { ok: true, app: "gastos-mensais", storage: "json-file" });
    }

    if ((pathname === "/actions" || pathname === "/actions/") && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 6_000_000) return sendJson(res, 413, { error: "corpo muito grande" });
      }
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return sendJson(res, 400, { error: "JSON inválido" });
      }
      const handler = actions[body?.action];
      if (!handler) {
        return sendJson(res, 404, { error: `unknown action: ${String(body?.action)}` });
      }
      try {
        const data = await handler(body.args ?? {});
        return sendJson(res, 200, { data });
      } catch (err) {
        if (err instanceof ActionError) return sendJson(res, 400, { error: err.message });
        throw err;
      }
    }

    const routes = {
      "/": "index.html",
      "/termos": "termos.html",
      "/privacidade": "privacidade.html",
    };
    const rel = routes[pathname] || pathname.replace(/^\/+/, "");
    const safeRel = normalize(rel);
    if (safeRel.startsWith("..") || safeRel.includes("\0") || safeRel.endsWith(".b64")) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("not found");
    }
    const filePath = join(PUBLIC_DIR, safeRel);
    const info = await stat(filePath).catch(() => null);
    if (info?.isFile()) return await sendFile(res, filePath);
    if (safeRel.endsWith(".webp")) {
      const b64Info = await stat(`${filePath}.b64`).catch(() => null);
      if (b64Info?.isFile()) return await sendFile(res, filePath);
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
  } catch (err) {
    console.error("[gastos-mensais]", err);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("internal error");
  }
});

await loadState();
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Gastos Mensais standalone on http://localhost:${PORT} (health: /health, dados: ${DATA_FILE})`);
});
