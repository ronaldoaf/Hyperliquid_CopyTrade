// Regra nova de seleção (backtests em /mnt/project-files/backtest_scores, dez/2026), numa segunda conta simulada
// separada da original (tabelas r8_*), para comparar as duas:
// - Universo: contas do leaderboard da Hyperliquid com volume all-time >= US$ 5 mi e conta >= US$ 10 mil, com 12 semanas
//   de histórico. Para não buscar 10 mil carteiras, sorteia uma amostra (como no backtest, que usou 3 mil).
// - Score = média dos percentis de 6 métricas do histórico semanal: conta maior, retorno de 1 e 4 semanas, ROI all-time,
//   volatilidade menor e drawdown menor (12 semanas). O score é filtro, não ranking: passam os 40% melhores.
// - Atividade: pelo menos 5 execuções nas 8 semanas anteriores e 1 nas últimas 2 semanas.
// - Giro (volume das execuções nas 8 semanas anteriores / valor da conta) de no máximo 10x. Sem histórico completo de
//   execuções, o giro é tratado como alto.
// - 20 contas, peso igual, renovadas a cada 8 semanas. Quem continua aprovado fica; as vagas são preenchidas em ordem
//   aleatória entre os aprovados, respeitando o teto de correlação de 0,40 com os já seguidos.
// - Ao começar a seguir, copia também as posições já abertas (como no backtest); a conta original só copia as novas.
// - Quem sai entra em run-off, com as mesmas regras da conta original. A cópia usa o mesmo motor (paper.js).
import { info } from './hyperliquid.js';
import { fetchLeaderboard, parseRow } from './hlscore.js';
import { correlation, dailyReturns } from './portfolios.js';
import { PAPER, migratePaper } from './paper.js';

const DAY = 86_400_000, WEEK = 7 * DAY;
const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : Number(process.env[k]));

export const RULE8 = {
  p: 'r8',
  name: 'Regra nova (top 40% do score novo, giro ≤ 10×, 20 contas, renova a cada 8 semanas)',
  cfg: {
    ...PAPER,
    capital: env('R8_CAPITAL', 100_000),
    maxTraders: env('R8_MAX_TRADERS', 20),
    allocFrac: env('R8_ALLOC', 0.05),
    maxCorr: env('R8_MAX_CORR', 0.4),
    topFrac: env('R8_TOP_FRAC', 0.4),
    maxTurnover: env('R8_MAX_TURNOVER', 10),
    // Atividade mínima: execuções nas 8 semanas anteriores e nas últimas 2 semanas (contas paradas ficam de fora).
    minFills8w: env('R8_MIN_FILLS_8W', 5),
    minFills2w: env('R8_MIN_FILLS_2W', 1),
    minAllTimeVolume: env('R8_MIN_VLM', 5_000_000),
    minAccount: env('R8_MIN_ACCOUNT', 10_000),
    sampleSize: env('R8_SAMPLE', 3000),
    renewWeeks: env('R8_RENEW_WEEKS', 8),
    // O backtest mediu o retorno da conta inteira, incluindo o que ela já tinha aberto. Por isso, aqui, ao começar a
    // seguir copia também as posições já abertas (a conta original só copia as novas). R8_COPY_EXISTING=0 desliga.
    copyExisting: env('R8_COPY_EXISTING', 1) === 1,
    delayMs: env('R8_DELAY_MS', 1200),
    // No backtest a cópia usava a mesma alavancagem do trader; aqui ficam tetos largos só de segurança.
    traderLeverage: env('R8_TRADER_LEV', 10),
    assetCap: env('R8_ASSET_CAP', 0.5),
    totalLeverage: env('R8_TOTAL_LEV', 3),
    enterScore: null, exitScore: null, riskScore: null, maxMisses: null, evalEveryDays: null,
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;

// ---------- métricas (mesma definição do backtest, a2.py) ----------

function interp(ts, vs, x) {
  if (x <= ts[0]) return vs[0];
  for (let i = 1; i < ts.length; i++) {
    if (x <= ts[i]) return vs[i - 1] + (vs[i] - vs[i - 1]) * (x - ts[i - 1]) / (ts[i] - ts[i - 1] || 1);
  }
  return vs.at(-1);
}

// portfolio: resposta de {type:'portfolio'}. c: data da avaliação (ms). Devolve null se não houver 12 semanas.
export function weeklyMetrics(portfolio, c, cfg = RULE8.cfg) {
  const all = portfolio?.find(([k]) => k === 'allTime')?.[1];
  const ph = all?.pnlHistory, ah = all?.accountValueHistory;
  if (!ph?.length || ph.length < 3 || ah?.length !== ph.length) return null;
  const t = ph.map((x) => x[0]), pn = ph.map((x) => Number(x[1])), av = ah.map((x) => Number(x[1]));
  if (c - 12 * WEEK < t[0]) return null;
  const E = interp(t, av, c);
  if (!(E >= cfg.minAccount)) return null;
  const g = Array.from({ length: 13 }, (_, i) => c - (12 - i) * WEEK);
  const P = g.map((x) => interp(t, pn, x));
  const Av = g.map((x) => Math.max(interp(t, av, x), 1));
  const wr = P.slice(1).map((p, i) => Math.max(-1, Math.min(1, (p - P[i]) / Av[i])));
  const m = mean(wr);
  let peak = -Infinity, dd = 0;
  for (const p of P) { peak = Math.max(peak, p); dd = Math.max(dd, (peak - p) / E); }
  const maxAv = Math.max(1, ...av.filter((_, i) => t[i] <= c));
  return {
    E, logE: Math.log10(E), r1: wr.at(-1), r4: (P[12] - P[8]) / E, rall: interp(t, pn, c) / maxAv,
    vol12: Math.sqrt(mean(wr.map((x) => (x - m) ** 2))), dd12: dd,
  };
}

// Percentil (0 a 1, empates com a média) como pandas rank(pct=True).
function pctRank(values) {
  const idx = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(values.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[idx[k][1]] = r / values.length;
    i = j + 1;
  }
  return out;
}

const FEATURES = [['logE', 1], ['r1', 1], ['r4', 1], ['rall', 1], ['vol12', -1], ['dd12', -1]];

// rows: [{address, metrics}]. Acrescenta score (0 a 1) e pct (percentil do score).
export function scoreRows(rows) {
  const parts = FEATURES.map(([f, s]) => pctRank(rows.map((r) => s * r.metrics[f])));
  rows.forEach((r, i) => { r.score = mean(parts.map((p) => p[i])); });
  const pct = pctRank(rows.map((r) => r.score));
  rows.forEach((r, i) => { r.pct = pct[i]; });
  return rows;
}

// Escolha do grupo. eligible: aprovados no score, em ordem aleatória. current: seguidos ativos.
// turnoverOk(addr) e corr(a, b) são assíncronas/sincrônicas injetadas para teste.
export async function pickGroup({ eligible, current, turnoverOk, corr, cfg = RULE8.cfg }) {
  const byAddr = new Map(eligible.map((e) => [e.address, e]));
  const actions = [], held = [];
  for (const f of current) {
    const e = byAddr.get(f.address);
    if (e && await turnoverOk(e)) { actions.push({ address: f.address, action: 'keep', score: e.score }); held.push(e); }
    else actions.push({ address: f.address, action: 'runoff', reason: e ? `giro > ${cfg.maxTurnover}x ou sem atividade` : 'fora dos 40% melhores' });
  }
  const busy = new Set(current.map((f) => f.address));
  for (const e of eligible) {
    if (held.length >= cfg.maxTraders) break;
    if (busy.has(e.address)) continue;
    if (held.some((h) => corr(h, e) > cfg.maxCorr)) continue;
    if (!(await turnoverOk(e))) continue;
    actions.push({ address: e.address, action: 'enter', score: e.score, turnover: e.turnover });
    held.push(e);
  }
  return actions;
}

export function shuffle(a, rand = Math.random) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ---------- coleta ----------

// Volume (US$) e número de execuções (agregadas) em [from, to), e quantas nas últimas recentMs.
// null se a API não cobrir o período (limite de 10 mil execuções).
export async function pastActivity(user, from, to, call = info, recentMs = 2 * WEEK) {
  let vol = 0, n = 0, recent = 0, start = from;
  for (let page = 0; page < 5; page++) {
    const batch = await call({ type: 'userFillsByTime', user, startTime: start, endTime: to - 1, aggregateByTime: true });
    for (const f of batch) {
      if (f.time >= to) continue;
      vol += Number(f.px) * Number(f.sz); n++;
      if (f.time >= to - recentMs) recent++;
    }
    if (batch.length < 2000) return { vol, n, recent };
    start = Math.max(...batch.map((f) => f.time)) + 1;
  }
  return null;
}

let running = false;

// Renovação: roda em segundo plano (leva cerca de 1 hora pela quantidade de carteiras).
export async function renewRule8(db, { now = Date.now(), force = false, call = info } = {}) {
  const A = RULE8, cfg = A.cfg;
  migratePaper(db, A);
  const get = (k) => { const v = db.prepare('SELECT value FROM r8_state WHERE key = ?').get(k)?.value; return v == null ? null : JSON.parse(v); };
  const set = (k, v) => db.prepare('INSERT INTO r8_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, JSON.stringify(v));
  if (running || (!force && now - (get('last_eval') ?? 0) < cfg.renewWeeks * WEEK)) return null;
  running = true;
  try {
    const rows = (await fetchLeaderboard({ now })).map(parseRow)
      .filter((r) => r.w.allTime?.vlm >= cfg.minAllTimeVolume && r.accountValue >= cfg.minAccount);
    const current = db.prepare("SELECT * FROM r8_followers WHERE status = 'active'").all();
    const curSet = new Set(current.map((f) => f.address));
    const sample = [...rows.filter((r) => curSet.has(r.address)),
      ...shuffle(rows.filter((r) => !curSet.has(r.address))).slice(0, cfg.sampleSize)];
    console.log(`[r8] renovação: ${rows.length} contas no universo, buscando ${sample.length} carteiras`);
    const scored = [];
    for (const r of sample) {
      try {
        const portfolio = await call({ type: 'portfolio', user: r.address });
        const metrics = weeklyMetrics(portfolio, now, cfg);
        if (metrics) scored.push({ address: r.address, name: r.displayName, metrics, returns: dailyReturns(portfolio), lb: r });
      } catch (err) {
        console.error(`[r8] ${r.address}: ${err.message}`);
      }
      await sleep(cfg.delayMs);
    }
    scoreRows(scored);
    const eligible = shuffle(scored.filter((r) => r.pct >= 1 - cfg.topFrac));
    const turnoverOk = async (e) => {
      if (e.turnover === undefined) {
        // Atalho: volume de 30 dias do leaderboard acima do limite já reprova sem buscar as execuções.
        if (e.lb.w.month && e.lb.w.month.vlm / e.metrics.E > cfg.maxTurnover) e.turnover = e.lb.w.month.vlm / e.metrics.E;
        else {
          const act = await pastActivity(e.address, now - 8 * WEEK, now, call).catch(() => null);
          e.turnover = act == null ? Infinity : act.vol / e.metrics.E;
          e.active = act != null && act.n >= cfg.minFills8w && act.recent >= cfg.minFills2w;
          await sleep(cfg.delayMs);
        }
      }
      return e.turnover <= cfg.maxTurnover && e.active !== false;
    };
    const corr = (a, b) => (a.returns && b.returns ? correlation(a.returns, b.returns) : 0);
    const actions = await pickGroup({ eligible, current, turnoverOk, corr, cfg });

    const equity = (() => {
      const cash = get('cash');
      const prices = get('last_prices') ?? {};
      return cash + db.prepare('SELECT * FROM r8_legs WHERE size != 0').all()
        .reduce((s, l) => s + l.size * ((prices[l.coin]?.mark ?? l.entry_px) - l.entry_px), 0);
    })();
    const alloc = cfg.allocFrac * equity;
    db.exec('BEGIN');
    try {
      for (const a of actions) {
        if (a.action === 'enter') {
          db.prepare(`INSERT INTO r8_followers (address, status, alloc, score, entered_at, misses, baseline)
            VALUES (?, 'active', ?, ?, ?, 0, ?)
            ON CONFLICT(address) DO UPDATE SET status = 'active', alloc = excluded.alloc, score = excluded.score,
              entered_at = excluded.entered_at, misses = 0, baseline = excluded.baseline, runoff_at = NULL, runoff_pnl = NULL,
              exit_reason = NULL, closed_at = NULL`).run(a.address, alloc, 100 * a.score, now, cfg.copyExisting ? '{}' : null);
        } else if (a.action === 'keep') {
          db.prepare('UPDATE r8_followers SET score = ?, alloc = ? WHERE address = ?').run(100 * a.score, alloc, a.address);
        } else {
          db.prepare(`UPDATE r8_followers SET status = 'runoff', exit_reason = ?, runoff_at = ?, runoff_pnl = NULL
            WHERE address = ?`).run(a.reason, now, a.address);
        }
      }
      db.prepare('INSERT OR REPLACE INTO r8_evaluations (ts, data) VALUES (?, ?)').run(now, JSON.stringify({
        equity, alloc, universe: rows.length, scored: scored.length, eligible: eligible.length,
        turnoverChecked: eligible.filter((e) => e.turnover !== undefined).length, actions,
      }));
      set('last_eval', now);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const n = actions.filter((a) => a.action !== 'runoff').length;
    console.log(`[r8] renovação: ${scored.length} pontuadas, ${eligible.length} no top 40%, seguindo ${n}`);
    return actions;
  } finally {
    running = false;
  }
}
