// Ranking e score próprios a partir de dados públicos da Hyperliquid (sem a API paga da Hyperdash).
// Fórmula documentada em docs/score_hyperliquid.md.
import { dailyReturns } from './portfolios.js';

const LEADERBOARD_URL = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
const DAY = 86_400_000;
export const MAX_DRAWDOWN = Number(process.env.HL_MAX_DRAWDOWN || 0.4);

export const HL_SCORE = {
  minAccount: Number(process.env.HL_MIN_ACCOUNT || 50_000),
  maxAccount: Number(process.env.HL_MAX_ACCOUNT || 50_000_000), // acima disso: fundos/market makers, não copiáveis
  minMonthVolume: Number(process.env.HL_MIN_MONTH_VLM || 100_000),
  maxMonthTurnover: Number(process.env.HL_MAX_TURNOVER || 150), // volume do mês / valor da conta
  groupSize: Number(process.env.HL_GROUP_SIZE || 100),
  cacheMs: 6 * 3600_000,
};

let cache = null;
export async function fetchLeaderboard({ now = Date.now(), fetchFn = fetch } = {}) {
  if (cache && now - cache.ts < HL_SCORE.cacheMs) return cache.rows;
  const res = await fetchFn(LEADERBOARD_URL, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`leaderboard HTTP ${res.status}`);
  const rows = (await res.json()).leaderboardRows;
  cache = { ts: now, rows };
  return rows;
}

const clip01 = (x) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0);

export function parseRow(r) {
  const w = Object.fromEntries((r.windowPerformances || []).map(([k, v]) => [k, {
    pnl: Number(v.pnl), roi: Number(v.roi), vlm: Number(v.vlm) }]));
  return { address: r.ethAddress.toLowerCase(), displayName: r.displayName ?? null, accountValue: Number(r.accountValue), w };
}

// Pré-score só com o leaderboard: decide quem entra no grupo coletado (o score final depende da coleta).
export function preScore(p) {
  const { month, allTime, week } = p.w;
  return 0.5 * clip01(month.roi / 0.3) + 0.3 * clip01(allTime.roi / 1) + 0.2 * clip01(week.roi / 0.1);
}

export function filterLeaderboard(rows, cfg = HL_SCORE) {
  const out = [];
  for (const r of rows) {
    const p = parseRow(r);
    const { month, allTime, week } = p.w;
    if (!month || !allTime || !week) continue;
    if (!(p.accountValue >= cfg.minAccount && p.accountValue <= cfg.maxAccount)) continue;
    if (!(month.pnl > 0 && allTime.pnl > 0 && month.roi > 0)) continue;
    if (!(month.vlm >= cfg.minMonthVolume)) continue;
    if (month.vlm / p.accountValue > cfg.maxMonthTurnover) continue;
    out.push({ ...p, preScore: preScore(p) });
  }
  return out.sort((a, b) => b.preScore - a.preScore);
}

// Converte para o formato que o coletor recebia da Hyperdash.
export function toGroupTrader(p) {
  return { address: p.address, displayName: p.displayName, tag: null, topAssets: [], copyScore: null,
    pnl: p.w.allTime.pnl, perpsEquity: p.accountValue, preScore: p.preScore, allTimeRoi: p.w.allTime.roi };
}

export async function hyperliquidGroup(opts = {}) {
  const cfg = { ...HL_SCORE, ...opts.cfg };
  return filterLeaderboard(await fetchLeaderboard(opts), cfg).slice(0, cfg.groupSize).map(toGroupTrader);
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const std = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };

export function maxDrawdown(rets) {
  let eq = 1, peak = 1, dd = 0;
  for (const r of rets) { eq *= 1 + r; peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); }
  return dd;
}

// Métricas de 30 dias e score 0–100. fills: execuções de 30 dias (closedPnl), ordersPerDay: média de 7 dias.
export function traderMetrics({ portfolio, fills = [], ordersPerDay = 0, allTimeRoi = null }) {
  const returns = dailyReturns(portfolio);
  const rs = returns ? [...returns.values()] : [];
  const vol = rs.length > 2 ? std(rs) : 0;
  const sharpe = vol > 0 ? (mean(rs) / vol) * Math.sqrt(365) : 0;
  const ret30 = rs.reduce((acc, x) => acc * (1 + x), 1) - 1;
  const drawdown = maxDrawdown(rs);
  // Taxa de acerto por ordem: soma do closedPnl das execuções de fechamento de cada ordem.
  const byOid = new Map();
  for (const f of fills) {
    const pnl = Number(f.closed_pnl ?? f.closedPnl);
    if (!pnl) continue;
    byOid.set(f.oid, (byOid.get(f.oid) ?? 0) + pnl);
  }
  const closes = [...byOid.values()];
  const winrate = closes.length ? closes.filter((x) => x > 0).length / closes.length : null;
  const m = { days: rs.length, sharpe, vol, ret30, drawdown, winrate, closes: closes.length, ordersPerDay, allTimeRoi };
  return { ...m, score: copyScore(m) };
}

export function copyScore({ days, sharpe, ret30, drawdown, winrate, closes, allTimeRoi }) {
  if (days < 20) return null;
  const s = 0.35 * clip01(sharpe / 4)
    + 0.20 * (1 - clip01(drawdown / 0.3))
    + 0.15 * clip01(ret30 / 0.3)
    + 0.15 * (closes >= 10 && winrate != null ? clip01((winrate - 0.3) / 0.4) : 0.5)
    + 0.15 * (allTimeRoi == null ? 0.5 : clip01(allTimeRoi / 1));
  // Mês negativo ou drawdown de 30 dias ≥ 40% limitam o score a 50 (abaixo do limite de saída do paper).
  const capped = ret30 > 0 && drawdown < MAX_DRAWDOWN ? s : Math.min(s, 0.5);
  return Math.round(1000 * capped * 100) / 1000;
}

export function tagFor(ordersPerDay, maxOrdersPerDay) {
  return maxOrdersPerDay > 0 && ordersPerDay > maxOrdersPerDay ? 'scalp' : 'swing';
}
export { DAY };
