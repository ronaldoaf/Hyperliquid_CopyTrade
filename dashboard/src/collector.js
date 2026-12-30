import { join } from 'node:path';
import { GROUPS, getGroupTraders } from './hyperdash.js';
import { getClearinghouseState, getPortfolio, getFillsSince, parsePositions, parsePortfolioPnl } from './hyperliquid.js';
import { appendRaw } from './archive.js';
import { hyperliquidGroup, traderMetrics, tagFor } from './hlscore.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// O SQLite não aceita undefined; campos ausentes na API viram NULL.
const bind = (...values) => values.map((v) => (v === undefined || Number.isNaN(v) ? null : v));
const FIRST_FILLS_WINDOW_MS = 30 * 24 * 3600_000;

export async function collect(db, { groupId, rawDir, traderDelayMs = 2500, maxOrdersPerDay = 0, scoreSource = 'hyperliquid' }) {
  const ts = Date.now();
  try {
    // 1. Grupo de traders. Padrão: leaderboard público da Hyperliquid com score próprio (docs/score_hyperliquid.md).
    // Com SCORE_SOURCE=hyperdash, os grupos da página Copytrade da Hyperdash (API paga desde dez/2026).
    const groups = {};
    const ownScore = scoreSource !== 'hyperdash';
    if (ownScore) {
      try {
        groups[groupId] = await hyperliquidGroup();
      } catch (err) {
        console.error(`[collector] leaderboard: ${err.message}`);
      }
    } else {
      for (const g of GROUPS) {
        try {
          groups[g] = await getGroupTraders(g);
        } catch (err) {
          console.error(`[collector] grupo ${g}: ${err.message}`);
        }
      }
      appendRaw(rawDir, ts, Object.entries(groups).map(([group, data]) => ({ kind: 'hyperdash_group', group, data })));
    }
    const insertMember = db.prepare(`
      INSERT OR REPLACE INTO group_members (ts, group_id, address, rank, tag, copy_score, copy_score_v1,
        pnl, perps_equity, winrate, sharpe, drawdown, total_trades, pnl_cohort, size_cohort, last_fill_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    db.exec('BEGIN');
    for (const [g, list] of Object.entries(groups)) {
      [...list].sort((a, b) => (b.copyScore ?? -1) - (a.copyScore ?? -1)).forEach((t, i) => {
        insertMember.run(...bind(ts, g, t.address.toLowerCase(), i + 1, t.tag, t.copyScore, t.copyScoreV1,
          Number(t.pnl), Number(t.perpsEquity), t.winrate, t.sharpe, t.drawdown, t.totalTrades,
          t.pnlCohort, t.sizeCohort, t.lastFillAt, JSON.stringify(t)));
      });
    }
    db.exec('COMMIT');
    const fresh = Boolean(groups[groupId]);

    // 2. Detalhes na Hyperliquid de todos os traders do Top 100 e dos membros das carteiras.
    // Se a fonte falhar, usa a última composição conhecida do grupo.
    let groupTraders = groups[groupId];
    if (!groupTraders) {
      const lastTs = db.prepare('SELECT MAX(ts) AS ts FROM group_members WHERE group_id = ?').get(groupId)?.ts;
      if (!lastTs) throw new Error(`sem dados do grupo ${groupId}`);
      groupTraders = db.prepare('SELECT data FROM group_members WHERE group_id = ? AND ts = ?').all(groupId, lastTs).map((r) => JSON.parse(r.data));
      console.error(`[collector] fonte do grupo indisponível: usando ${groupTraders.length} traders de ${new Date(lastTs).toISOString()}`);
    }
    const inGroup = new Set(groupTraders.map((t) => t.address.toLowerCase()));
    // Membros das carteiras e traders seguidos no paper trading continuam sendo coletados fora do Top 100.
    const extras = db.prepare(`SELECT DISTINCT a.address, t.display_name, t.tag FROM (
        SELECT address FROM portfolio_members UNION SELECT address FROM paper_followers WHERE status != 'closed'
      ) a LEFT JOIN traders t USING (address)`).all()
      .filter((m) => !inGroup.has(m.address))
      .map((m) => ({ address: m.address, displayName: m.display_name, tag: m.tag, extra: true }));
    const traders = [...groupTraders, ...extras];
    const portfolios = new Map();
    const upsertTrader = db.prepare(`
      INSERT INTO traders (address, display_name, first_seen, last_seen, in_group, top_assets, tag)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(address) DO UPDATE SET display_name = excluded.display_name,
        last_seen = excluded.last_seen, in_group = 1, top_assets = excluded.top_assets, tag = excluded.tag`);
    const insertSnap = db.prepare(`
      INSERT INTO snapshots (ts, address, copy_score, account_value, pnl_day, pnl_week, pnl_month,
        pnl_all_time, winrate, sharpe, drawdown, total_trades, open_positions, tag, perps_equity, total_value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const touchTrader = db.prepare('UPDATE traders SET last_seen = ? WHERE address = ?');
    const deletePos = db.prepare('DELETE FROM positions WHERE address = ?');
    const insertPos = db.prepare(`
      INSERT INTO positions (address, coin, size, entry_px, position_value, unrealized_pnl,
        leverage, liquidation_px, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertPosHist = db.prepare(`
      INSERT OR REPLACE INTO position_snapshots (ts, address, coin, size, entry_px, position_value,
        unrealized_pnl, leverage, liquidation_px) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertFill = db.prepare(`
      INSERT OR IGNORE INTO fills (address, tid, time, coin, px, sz, side, dir, start_position,
        closed_pnl, fee, fee_token, crossed, oid, hash, raw)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const getCursor = db.prepare('SELECT last_time FROM fill_cursor WHERE address = ?');
    const isHighFreq = db.prepare('SELECT high_freq FROM traders WHERE address = ?');
    const countRecentOrders = db.prepare('SELECT COUNT(DISTINCT oid) AS n FROM fills WHERE address = ? AND time >= ?');
    const recentFills = db.prepare('SELECT oid, closed_pnl FROM fills WHERE address = ? AND time >= ?');
    const setTag = db.prepare('UPDATE traders SET tag = ? WHERE address = ?');
    const updateMember = db.prepare(`UPDATE group_members SET copy_score = ?, tag = ?, winrate = ?, sharpe = ?,
      drawdown = ?, total_trades = ? WHERE ts = ? AND group_id = ? AND address = ?`);
    const markHighFreq = db.prepare('UPDATE traders SET high_freq = 1 WHERE address = ?');
    const setCursor = db.prepare(`INSERT INTO fill_cursor (address, last_time) VALUES (?, ?)
      ON CONFLICT(address) DO UPDATE SET last_time = excluded.last_time`);

    let failures = 0, newFills = 0;
    for (const t of traders) {
      const address = t.address.toLowerCase();
      const since = getCursor.get(address)?.last_time ?? ts - FIRST_FILLS_WINDOW_MS;
      // A marcação é permanente: quem já operou demais não volta a ter as execuções coletadas.
      let highFreq = isHighFreq.get(address)?.high_freq === 1;
      // Média de ordens por dia nos últimos 7 dias (uma ordem pode gerar várias execuções).
      if (!highFreq && maxOrdersPerDay > 0 && countRecentOrders.get(address, ts - 7 * 24 * 3600_000).n / 7 > maxOrdersPerDay) {
        markHighFreq.run(address);
        highFreq = true;
        console.log(`[collector] ${address} marcado como alta frequência`);
      }
      let state, portfolio, fills;
      try {
        [state, portfolio, fills] = await Promise.all([
          getClearinghouseState(address), getPortfolio(address),
          highFreq ? [] : getFillsSince(address, since),
        ]);
      } catch (err) {
        failures++;
        console.error(`[collector] ${address}: ${err.message}`);
        await sleep(traderDelayMs);
        continue;
      }
      // O portfolio traz curvas longas e muda pouco entre coletas, então vai para o bruto só uma vez por hora.
      appendRaw(rawDir, ts, [
        { kind: 'clearinghouse_state', address, data: state },
        ...(new Date(ts).getMinutes() < 15 ? [{ kind: 'portfolio', address, data: portfolio }] : []),
      ]);
      portfolios.set(address, portfolio);
      const pos = parsePositions(state);
      const pnl = parsePortfolioPnl(portfolio);
      db.exec('BEGIN');
      try {
        if (t.extra) touchTrader.run(ts, address);
        else upsertTrader.run(...bind(address, t.displayName, ts, ts, JSON.stringify(t.topAssets || []), t.tag));
        deletePos.run(address);
        for (const p of pos.positions) {
          const row = [address, p.coin, p.size, p.entryPx, p.positionValue, p.unrealizedPnl, p.leverage, p.liquidationPx];
          insertPos.run(...bind(...row, ts));
          insertPosHist.run(...bind(ts, ...row));
        }
        for (const f of fills) {
          newFills += Number(insertFill.run(...bind(address, f.tid, f.time, f.coin, Number(f.px), Number(f.sz),
            f.side, f.dir, Number(f.startPosition), Number(f.closedPnl), Number(f.fee), f.feeToken,
            f.crossed ? 1 : 0, f.oid, f.hash, JSON.stringify(f))).changes);
        }
        let snap = t;
        if (ownScore) {
          const opd = countRecentOrders.get(address, ts - 7 * 24 * 3600_000).n / 7;
          const m = traderMetrics({ portfolio, ordersPerDay: opd, allTimeRoi: t.allTimeRoi ?? null,
            fills: recentFills.all(address, ts - 30 * 24 * 3600_000) });
          snap = { ...t, copyScore: m.score, winrate: m.winrate == null ? null : 100 * m.winrate, sharpe: m.sharpe,
            drawdown: 100 * m.drawdown, totalTrades: m.closes, tag: highFreq ? 'scalp' : tagFor(opd, maxOrdersPerDay) };
          if (!t.extra) {
            setTag.run(snap.tag, address);
            if (fresh) updateMember.run(m.score, snap.tag, snap.winrate, m.sharpe, snap.drawdown, m.closes, ts, groupId, address);
          }
        }
        insertSnap.run(...bind(ts, address, snap.copyScore, pos.accountValue, pnl.day, pnl.week, pnl.month,
          pnl.allTime, snap.winrate, snap.sharpe, snap.drawdown, snap.totalTrades, pos.positions.length, snap.tag,
          Number(t.perpsEquity), pnl.totalValue));
        if (fills.length) setCursor.run(address, Math.max(...fills.map((f) => f.time)));
        else if (!getCursor.get(address)) setCursor.run(address, since);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      await sleep(traderDelayMs);
    }

    const current = [...inGroup];
    db.prepare(`UPDATE traders SET in_group = 0 WHERE address NOT IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(current));
    db.prepare('INSERT INTO runs (ts, ok, traders, error) VALUES (?, 1, ?, ?)')
      .run(ts, traders.length, failures ? `${failures} carteiras falharam` : null);
    console.log(`[collector] ${groupTraders.length} traders do ${groupId} + ${extras.length} de carteiras, ${newFills} fills novos, ${failures} falhas, ${Math.round((Date.now() - ts) / 1000)}s`);
    return { ts, portfolios };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    db.prepare('INSERT INTO runs (ts, ok, traders, error) VALUES (?, 0, 0, ?)').run(ts, err.message);
    console.error(`[collector] falhou: ${err.message}`);
  }
}
