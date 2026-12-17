// Gastos Mensais — servidor standalone (Node, sem dependências).
// © Victor Ryan Severino de Morais. Todos os direitos reservados.
//
// Serve o build do espaço Muse `gastos-mensais` (public/) e implementa as
// actions do front com persistência em arquivo JSON local (data/gastos.json,
// ou $DATA_DIR/gastos.json). Sem banco externo e sem login: é um app pessoal
// de um usuário só — quem tiver o link vê e edita os lançamentos.
//
// SINCRONIZAÇÃO COM A LISTA DE COMPRAS: no Muse, as compras finalizadas no
// app Lista de Compras entram aqui como gasto de Mercado, sem duplicar.
// Nesta versão standalone isso NÃO acontece automaticamente: são servidores
// separados e não há canal entre eles. O botão "Sincronizar agora" responde
// com um aviso amigável (não quebra a tela) e o Mercado é lançado
// manualmente no +. A action `importShoppingPurchases` continua existindo
// (mesma deduplicação do Muse) como porta de importação futura: se um dia
// os dois apps rodarem no mesmo servidor, ou a Lista expuser um endpoint,
// basta POSTar as compras nela. Ver README.md.
import { createServer } from "node:http";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8787);
const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const DATA_DIR = process.env.DATA_DIR || join(ROOT, "data");
const DATA_FILE = join(DATA_DIR, "gastos.json");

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

// ---------- estado persistido ----------
function emptyState() {
  return {
    nextId: 1,
    transactions: [], // {id,type,description,category,amountCents,date,fixed,source,sourceRef,edited,note}
    goals: [], // {category,limitCents}
    sync: { lastSyncAt: null, pendingSince: null, lastResult: "" },
    deletedSources: [], // sourceRefs apagados: importação não ressuscita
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
    if (!Array.isArray(state.deletedSources)) state.deletedSources = [];
    if (!state.sync || typeof state.sync !== "object") state.sync = emptyState().sync;
    const maxId = state.transactions.reduce((m, t) => Math.max(m, t.id || 0), 0);
    if (!Number.isInteger(state.nextId) || state.nextId <= maxId) state.nextId = maxId + 1;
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

// ---------- validação (espelha o zod do espaço Muse) ----------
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
    note,
  };
}

function publicTx(t) {
  return {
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
  };
}

function monthRange(month) {
  const [y = 1970, m = 1] = month.split("-").map(Number);
  const start = `${month}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  const prev = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
  return { start, next, prev };
}

// ---------- actions (mesmos nomes e formatos do espaço Muse) ----------
const actions = {
  async getMonth(args) {
    const month = args?.month;
    if (typeof month !== "string" || !/^\d{4}-\d{2}$/.test(month)) fail("Mês inválido.");
    const { start, next, prev } = monthRange(month);
    const rows = state.transactions
      .filter((t) => t.date >= start && t.date < next)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
    const prevRows = state.transactions.filter((t) => t.date >= prev && t.date < start);
    return {
      transactions: rows.map(publicTx),
      prevInCents: prevRows.filter((t) => t.type === "in").reduce((s, t) => s + t.amountCents, 0),
      prevOutCents: prevRows.filter((t) => t.type === "out").reduce((s, t) => s + t.amountCents, 0),
      goals: [...state.goals]
        .sort((a, b) => a.category.localeCompare(b.category))
        .map((g) => ({ category: g.category, limitCents: g.limitCents })),
      sync: {
        lastSyncAt: state.sync.lastSyncAt ?? null,
        pendingSince: null, // standalone nunca fica "sincronizando"
        lastResult: state.sync.lastResult || "",
      },
      importedCount: state.transactions.filter((t) => t.source === "lista-compras").length,
    };
  },

  async addTransaction(args) {
    const input = txInput(args);
    const tx = {
      id: state.nextId++,
      ...input,
      source: "manual",
      sourceRef: null,
      edited: false,
    };
    state.transactions.push(tx);
    await persist();
    return { id: tx.id };
  },

  async updateTransaction(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const input = txInput(args);
    const tx = state.transactions.find((t) => t.id === args.id);
    if (!tx) fail("Lançamento não encontrado.");
    Object.assign(tx, input, { edited: true });
    await persist();
    return { ok: true };
  },

  async deleteTransaction(args) {
    if (!isInt(args?.id) || args.id <= 0) fail("Lançamento inválido.");
    const tx = state.transactions.find((t) => t.id === args.id);
    if (tx?.sourceRef && !state.deletedSources.includes(tx.sourceRef)) {
      state.deletedSources.push(tx.sourceRef);
    }
    state.transactions = state.transactions.filter((t) => t.id !== args.id);
    await persist();
    return { ok: true };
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

  // No Muse isto dispara a sincronização com a Lista de Compras. Aqui, sem
  // canal entre servidores, responde com aviso amigável e não muda nada:
  // a tela mostra a mensagem e segue funcionando (Mercado manual no +).
  async requestShoppingSync() {
    return {
      started: false,
      message:
        "Nesta versão standalone a sincronização automática com a Lista de Compras não está ligada. Lança o Mercado manualmente no +.",
    };
  },

  // Porta de importação futura (mesma deduplicação do Muse): recebe as
  // compras finalizadas e salva como gasto de Mercado, sem duplicar, sem
  // ressuscitar apagados e sem sobrescrever edição manual. Nada chama isto
  // automaticamente hoje — ver README.md.
  async importShoppingPurchases(args) {
    const purchases = args?.purchases;
    if (!Array.isArray(purchases) || purchases.length > 200) fail("Compras inválidas.");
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
      const sourceRef = typeof p?.sourceRef === "string" ? p.sourceRef.trim() : "";
      if (
        !sourceRef ||
        sourceRef.length > 80 ||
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
      if (p.totalCents <= 0 || dead.has(sourceRef)) {
        skipped++;
        continue;
      }
      const found = byRef.get(sourceRef);
      if (!found) {
        state.transactions.push({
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
          sourceRef,
          edited: false,
          note: "Veio da Lista de Compras",
        });
        imported++;
      } else if (found.edited !== true && (found.amountCents !== p.totalCents || found.date !== p.date)) {
        found.amountCents = p.totalCents;
        found.date = p.date;
        updated++;
      } else {
        skipped++;
      }
    }
    state.sync.lastSyncAt = new Date().toISOString();
    state.sync.pendingSince = null;
    state.sync.lastResult =
      imported > 0
        ? `${imported} ${imported === 1 ? "compra nova entrou" : "compras novas entraram"}`
        : "Nenhuma compra nova";
    await persist();
    return { imported, updated, skipped };
  },

  async exportData() {
    const rows = [...state.transactions].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id,
    );
    return {
      transactions: rows.map(publicTx),
      goals: [...state.goals]
        .sort((a, b) => a.category.localeCompare(b.category))
        .map((g) => ({ category: g.category, limitCents: g.limitCents })),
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
  const data = await readFile(filePath);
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

    if (pathname === "/actions" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 1_000_000) return sendJson(res, 413, { error: "corpo muito grande" });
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
    if (safeRel.startsWith("..") || safeRel.includes("\0")) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("not found");
    }
    const filePath = join(PUBLIC_DIR, safeRel);
    const info = await stat(filePath).catch(() => null);
    if (info?.isFile()) return await sendFile(res, filePath);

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
