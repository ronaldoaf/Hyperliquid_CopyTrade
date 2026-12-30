# Score próprio a partir da Hyperliquid

Desde dezembro de 2026 a API GraphQL da Hyperdash responde 403 ("use one of our data plans"). O coletor passou a
montar o grupo de traders e o score só com dados públicos da Hyperliquid (`dashboard/src/hlscore.js`).
`SCORE_SOURCE=hyperdash` volta ao comportamento antigo (exige plano pago).

## 1. Grupo (substitui o Top 100 da Hyperdash)

Fonte: `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard` (~49 mil contas, ~40 MB; cache de 6 h).

Filtros (variáveis de ambiente entre parênteses):

| Critério | Padrão |
|---|---|
| Valor da conta entre `HL_MIN_ACCOUNT` e `HL_MAX_ACCOUNT` | US$ 50 mil a 50 mi (acima: fundos/market makers) |
| PnL do mês > 0, ROI do mês > 0 e PnL all-time > 0 | — |
| Volume do mês ≥ `HL_MIN_MONTH_VLM` | US$ 100 mil |
| Giro do mês (volume / conta) ≤ `HL_MAX_TURNOVER` | 150× (corta HFT e market makers) |

Os que passam são ordenados pelo pré-score e os `HL_GROUP_SIZE` (100) primeiros formam o grupo:

    pré-score = 0,5·clip(ROI_mês / 30%) + 0,3·clip(ROI_allTime / 100%) + 0,2·clip(ROI_semana / 10%)

`clip` limita a [0, 1]. Em 30/12/2026: 48.885 contas no leaderboard, 2.750 passam nos filtros (535 com conta ≥ US$ 1 mi).

Se o leaderboard falhar, o coletor usa a última composição gravada em `group_members` (vale também para a Hyperdash).

## 2. Score (0–100, gravado como `copy_score`)

Calculado a cada coleta, depois de buscar o portfolio e os fills do trader:

| Componente | Peso | Mapeamento |
|---|---|---|
| Sharpe anualizado de 30 dias (retornos diários do portfolio, como em `portfolios.js`) | 35% | clip(Sharpe / 4) |
| Drawdown máximo de 30 dias | 20% | 1 − clip(DD / 30%) |
| Retorno de 30 dias | 15% | clip(ret / 30%) |
| Taxa de acerto por ordem (soma do `closedPnl` por `oid`, 30 dias) | 15% | clip((acerto − 30%) / 40%); 0,5 se < 10 ordens fechadas |
| ROI all-time do leaderboard | 15% | clip(ROI / 100%); 0,5 se desconhecido |

Regras: menos de 20 dias de retornos → score nulo (fora dos candidatos). Retorno de 30 dias ≤ 0 ou drawdown máximo de
30 dias ≥ 40% (`HL_MAX_DRAWDOWN`, 0,4) → score limitado a 50, abaixo da saída do paper (75).
`winrate`, `sharpe`, `drawdown` (em %) e `total_trades` (ordens fechadas) dos snapshots passam a ser os nossos.

Marcação: média de ordens/dia em 7 dias > `MAX_ORDERS_PER_DAY` (20) → `tag = 'scalp'`; senão `'swing'`. O paper e as
carteiras continuam usando `tag = 'swing'`, `in_group = 1` e `copy_score` como antes; os limiares do paper (entrada 85,
saída 75) foram mantidos.

Coleta de teste (30/12/2026, 40 primeiros do grupo, com o limite de drawdown): 37 com score, 10 ≥ 85, 21 ≥ 75
(19 swing), 11 com drawdown ≥ 40%, 3 marcados como scalp.

## Limitações

- Retornos diários dependem do portfolio da Hyperliquid (depósitos e saques são descontados pelo valor da véspera).
- A amostra diária para a engenharia reversa do copyScore (`score-samples.js`) ainda chama a Hyperdash e vai falhar;
  desligar com `SCORE_SAMPLES=0`.
