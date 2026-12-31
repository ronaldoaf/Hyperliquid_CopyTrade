import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { weeklyMetrics, scoreRows, pickGroup, pastActivity, RULE8 } from '../src/rule8w.js';
import { migratePaper, paperTick, MAIN } from '../src/paper.js';

const W = 7 * 86_400_000;
const pf = (pts) => [['allTime', { pnlHistory: pts.map(([t, p]) => [t, String(p)]), accountValueHistory: pts.map(([t, , a]) => [t, String(a)]) }]];

test('métricas semanais iguais ao backtest', () => {
  const c = 20 * W;
  // PnL sobe 1000 por semana com conta de 100 mil; última semana perde 2000.
  const pts = Array.from({ length: 21 }, (_, i) => [i * W, i < 20 ? i * 1000 : 17000, 100_000]);
  const m = weeklyMetrics(pf(pts), c);
  assert.equal(m.E, 100_000);
  assert.equal(m.logE, 5);
  assert.ok(Math.abs(m.r1 + 0.02) < 1e-12);
  assert.ok(Math.abs(m.r4 - 0.01) < 1e-12); // 17000 - 16000
  assert.ok(Math.abs(m.dd12 - 0.02) < 1e-12);
  assert.ok(Math.abs(m.rall - 0.17) < 1e-12);
  assert.equal(weeklyMetrics(pf(pts), 5 * W), null); // sem 12 semanas
  assert.equal(weeklyMetrics(pf(pts.map(([t, p]) => [t, p, 5000])), c), null); // conta pequena
});

test('score é a média dos percentis, com volatilidade e drawdown invertidos', () => {
  const mk = (address, v) => ({ address, metrics: { logE: v, r1: v, r4: v, rall: v, vol12: -v, dd12: -v } });
  const rows = scoreRows([mk('a', 1), mk('b', 3), mk('c', 2)]);
  assert.deepEqual(rows.map((r) => r.pct), [1 / 3, 1, 2 / 3]);
  assert.equal(rows[1].score, 1);
});

test('grupo: mantém aprovados, tira os reprovados, respeita giro e correlação', async () => {
  const cfg = { ...RULE8.cfg, maxTraders: 3, maxCorr: 0.4, maxTurnover: 10 };
  const e = (address, turnover) => ({ address, score: 0.8, turnover });
  const eligible = [e('a', 2), e('x', 50), e('y', 1), e('z', 1), e('w', 1)];
  const corr = (p, q) => ([p.address, q.address].sort().join() === 'a,y' ? 0.9 : 0.1);
  const acts = await pickGroup({ eligible, current: [{ address: 'a' }, { address: 'old' }], turnoverOk: async (r) => r.turnover <= 10, corr, cfg });
  const by = Object.fromEntries(acts.map((x) => [x.address, x.action]));
  assert.deepEqual(by, { a: 'keep', old: 'runoff', z: 'enter', w: 'enter' });
});

test('volume passado e cobertura incompleta', async () => {
  assert.deepEqual(await pastActivity('u', 0, 10, async () => [{ px: '2', sz: '3', time: 1 }, { px: '1', sz: '1', time: 9 }], 5), { vol: 7, n: 2, recent: 1 });
  const full = Array.from({ length: 2000 }, (_, i) => ({ px: '1', sz: '1', time: i }));
  assert.equal(await pastActivity('u', 0, 10, async () => full), null);
});

test('as duas contas não se misturam', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE traders (address TEXT PRIMARY KEY, display_name TEXT)');
  migratePaper(db);
  migratePaper(db, RULE8);
  db.prepare("INSERT INTO r8_followers (address, status, alloc, entered_at, baseline) VALUES ('t', 'active', 5000, 0, '{}')").run();
  const prices = { ETH: { mid: 10, mark: 10, bid: 10, ask: 10, funding: 0 } };
  const fetchState = async () => ({ marginSummary: { accountValue: '100000' }, assetPositions: [{ position: { coin: 'ETH', szi: '200' } }] });
  await paperTick(db, { now: 1, prices, fetchState, A: RULE8 });
  await paperTick(db, { now: 1, prices, fetchState, A: MAIN });
  assert.equal(db.prepare('SELECT size FROM r8_legs').get().size, 10);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM paper_legs').get().n, 0);
});
