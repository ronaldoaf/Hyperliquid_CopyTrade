import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterLeaderboard, traderMetrics, copyScore, maxDrawdown, tagFor } from '../src/hlscore.js';

const DAY = 86_400_000;
const row = (address, av, month, allTime, vlm = 1e6) => ({
  ethAddress: address, accountValue: String(av), displayName: null,
  windowPerformances: [['day', { pnl: '0', roi: '0', vlm: '0' }], ['week', { pnl: '1', roi: '0.01', vlm: '1' }],
    ['month', { pnl: String(month * av), roi: String(month), vlm: String(vlm) }],
    ['allTime', { pnl: String(allTime * av), roi: String(allTime), vlm: String(vlm) }]],
});

test('filtro do leaderboard: conta mínima, mês e histórico positivos, giro máximo', () => {
  const rows = [
    row('0xA', 100_000, 0.2, 1), row('0xB', 1_000, 0.2, 1), row('0xC', 100_000, -0.1, 1),
    row('0xD', 100_000, 0.2, -0.5), row('0xE', 100_000, 0.2, 1, 1e9), row('0xF', 100_000, 0.05, 0.2),
  ];
  const out = filterLeaderboard(rows);
  assert.deepEqual(out.map((r) => r.address), ['0xa', '0xf']);
});

function portfolio(rets) {
  let av = 100_000, pnl = 0;
  const pnlH = [], avH = [];
  rets.forEach((r, i) => { pnl += av * r; av *= 1 + r; pnlH.push([i * DAY, String(pnl)]); avH.push([i * DAY, String(av)]); });
  return [['month', { pnlHistory: pnlH, accountValueHistory: avH }]];
}

test('score: curva estável e lucrativa pontua alto; mês negativo fica abaixo de 50', () => {
  const good = traderMetrics({ portfolio: portfolio([0, ...Array.from({ length: 29 }, (_, i) => (i % 3 ? 0.012 : -0.004))]),
    allTimeRoi: 1.5, fills: Array.from({ length: 20 }, (_, i) => ({ oid: i, closed_pnl: i % 4 ? 100 : -50 })) });
  assert.equal(good.days, 29);
  assert.ok(good.score > 85, `score ${good.score}`);
  const bad = traderMetrics({ portfolio: portfolio([0, ...Array.from({ length: 29 }, (_, i) => (i % 2 ? 0.01 : -0.015))]) });
  assert.ok(bad.ret30 < 0 && bad.score <= 50);
  assert.equal(copyScore({ days: 5 }), null);
});

test('drawdown máximo e marcação de alta frequência', () => {
  assert.ok(Math.abs(maxDrawdown([0.1, -0.5, 0.2]) - 0.5) < 1e-12);
  assert.equal(tagFor(25, 20), 'scalp');
  assert.equal(tagFor(3, 20), 'swing');
});

test('drawdown de 30 dias ≥ 40% limita o score a 50', () => {
  const base = { days: 29, sharpe: 6, ret30: 0.5, winrate: 0.9, closes: 50, allTimeRoi: 2 };
  assert.ok(copyScore({ ...base, drawdown: 0.39 }) > 75);
  assert.equal(copyScore({ ...base, drawdown: 0.4 }), 50);
  assert.equal(copyScore({ ...base, drawdown: 0.88 }), 50);
});
