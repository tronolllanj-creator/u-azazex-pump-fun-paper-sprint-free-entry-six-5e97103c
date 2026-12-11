/**
 * strategy.ts - Momentum trend-rider bot with tight risk caps for pump.fun replay v2.
 * Parameters are tunable via DEFAULT_PARAMS.
 */
import { runBot } from './vendor/agentfun-bot.ts';

export const DEFAULT_PARAMS = {
  minRqSol: 3000000000,
  maxRqSol: 60000000000,
  minCreateSlots: 600,
  lookbackSlots: 20,
  minBuys: 8,
  minBuyers: 12,
  minNetSol: 2500000000,
  minPriceGainPct: 15,
  maxPriceGainPct: 100,
  minOfHighPct: 98,
  maxLargestBuyerSharePct: 50,
  initialBuyLamports: 10000000,
  pyramidBuyLamports: 0,
  maxPositionCostLamports: 25000000,
  maxTotalCostLamports: 500000000,
  cooldownSlots: 400,
  stopLossPct: 6,
  trailingPeakPct: 101,
  trailingDropPct: 4,
  fadeNetSol: -100000000,
  bigSellSol: 1000000000,
  maxHoldSlots: 80,
  completionRideRqSol: 85000000000,
  probeBuyLamports: 0,
  targetCoins: 25,
  targetFills: 150,
  totalDurationSeconds: 14400
};

interface TradeRecord {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: number;
}

interface CurveTape {
  createSlot: number;
  trades: TradeRecord[];
  lastExitSlot: number;
  entriesCount: number;
}

interface PositionState {
  peakValueLamports: bigint;
  entrySlot: number;
  lastPyramidSlot: number;
}

export function createStrategy(params: Partial<typeof DEFAULT_PARAMS> = {}) {
  const p = { ...DEFAULT_PARAMS, ...params };

  const tapes = new Map<string, CurveTape>();
  const positionsMeta = new Map<string, PositionState>();
  const filledCoins = new Set<string>();
  let filledCount = 0;
  let firstSlot = 0;
  let latestSlot = 0;

  return {
    onBatch(state: any, batch: any) {
      if (batch.slot) {
        if (!firstSlot) firstSlot = batch.slot;
        latestSlot = Math.max(latestSlot, batch.slot);
      }

      for (const f of batch.fills || []) {
        if (f.status === 'filled') {
          if (!f.client_id || !f.client_id.startsWith('_')) {
            filledCount++;
            if (f.mint) filledCoins.add(f.mint);
          }
        }
      }

      for (const ev of batch.events || []) {
        if (ev.event === 'CreateEvent') {
          if (!tapes.has(ev.mint)) {
            tapes.set(ev.mint, {
              createSlot: ev.slot || batch.slot || 0,
              trades: [],
              lastExitSlot: -999999,
              entriesCount: 0
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let tape = tapes.get(ev.mint);
          if (!tape) {
            tape = {
              createSlot: (ev.slot || batch.slot || 0) - p.minCreateSlots,
              trades: [],
              lastExitSlot: -999999,
              entriesCount: 0
            };
            tapes.set(ev.mint, tape);
          }
          const vq = Number(ev.virtual_quote_reserves || 0);
          const vt = Number(ev.virtual_token_reserves || 1);
          const price = vt > 0 ? vq / vt : 0;

          tape.trades.push({
            slot: ev.slot || batch.slot || 0,
            buy: ev.is_buy,
            sol: BigInt(ev.sol_amount || 0),
            user: ev.user || 'unknown',
            price
          });

          const oldestAllowed = (ev.slot || batch.slot || 0) - p.lookbackSlots - 5;
          while (tape.trades.length > 0 && tape.trades[0].slot < oldestAllowed) {
            tape.trades.shift();
          }
        } else if (ev.event === 'CompleteEvent') {
          const tape = tapes.get(ev.mint);
          if (tape) {
            tape.lastExitSlot = batch.slot || latestSlot;
          }
        }
      }

      const orders: any[] = [];
      const now = batch.slot || latestSlot;
      const caps = state.hello.caps;
      const maxOpen = caps.max_open_positions || 5;
      const maxOrdersPerBatch = caps.max_orders_per_batch || 16;

      let totalCost = 0n;
      for (const [_, pos] of state.positions) {
        totalCost += BigInt(pos.cost_lamports || 0);
      }

      let openPosCount = state.committedPositionCount();

      for (const [mint, pos] of state.positions) {
        const tape = tapes.get(mint);
        const curve = state.curves.get(mint);
        const cost = BigInt(pos.cost_lamports || 0);
        let meta = positionsMeta.get(mint);
        if (!meta) {
          meta = { peakValueLamports: cost, entrySlot: now, lastPyramidSlot: now };
          positionsMeta.set(mint, meta);
        }

        let currentVal = cost;
        if (curve) {
          const vq = BigInt(curve.virtual_quote_reserves || 0);
          const vt = BigInt(curve.virtual_token_reserves || 0);
          const tok = BigInt(pos.token_amount || 0);
          if (vt + tok > 0n) {
            const gross = (tok * vq) / (vt + tok);
            currentVal = (gross * 9875n) / 10000n;
          }
        }

        if (currentVal > meta.peakValueLamports) {
          meta.peakValueLamports = currentVal;
        }

        const rqSol = curve ? BigInt(curve.real_quote_reserves || 0) : 0n;
        const isComplete = curve ? curve.complete : false;

        let shouldExit = false;
        if (!isComplete && rqSol < BigInt(p.completionRideRqSol)) {
          if (currentVal < (cost * BigInt(p.stopLossPct)) / 100n) shouldExit = true;
          if (meta.peakValueLamports >= (cost * BigInt(p.trailingPeakPct)) / 100n && currentVal < (meta.peakValueLamports * BigInt(p.trailingDropPct)) / 100n) shouldExit = true;
          
          if (tape) {
            let netSol20 = 0n;
            for (const t of tape.trades) {
              if (now - t.slot <= 20) {
                netSol20 += t.buy ? t.sol : -t.sol;
              }
            }
            if (netSol20 < BigInt(p.fadeNetSol)) shouldExit = true;

            for (const t of tape.trades) {
              if (!t.buy && t.sol >= BigInt(p.bigSellSol) && now - t.slot <= 10) {
                shouldExit = true;
              }
            }
          }

          if (now - meta.entrySlot > p.maxHoldSlots && currentVal < (cost * 110n) / 100n) {
            shouldExit = true;
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000
          });
          if (tape) tape.lastExitSlot = now;
          positionsMeta.delete(mint);
          openPosCount = Math.max(0, openPosCount - 1);
          continue;
        }

        if (!isComplete && tape && orders.length < maxOrdersPerBatch && openPosCount < maxOpen) {
          const recentTrades = tape.trades.filter(t => now - t.slot <= p.lookbackSlots);
          let netSol40 = 0n;
          for (const t of recentTrades) {
            netSol40 += t.buy ? t.sol : -t.sol;
          }

          if (currentVal >= cost && netSol40 >= 250000000n) {
            let lastBuyPrice = 0;
            for (let i = tape.trades.length - 1; i >= 0; i--) {
              if (tape.trades[i].buy) {
                lastBuyPrice = tape.trades[i].price;
                break;
              }
            }
            const currentPrice = curve && Number(curve.virtual_token_reserves) > 0 ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : lastBuyPrice;

            if (lastBuyPrice === 0 || currentPrice >= lastBuyPrice * 1.02) {
              if (totalCost + BigInt(p.pyramidBuyLamports) <= BigInt(p.maxTotalCostLamports) && cost + BigInt(p.pyramidBuyLamports) <= BigInt(p.maxPositionCostLamports)) {
                const maxBuy = state.maxBuyLamports(mint);
                const freeCash = state.freeCashLamports() - state.txFeeLamports();
                const buyAmount = BigInt(p.pyramidBuyLamports);
                if (buyAmount <= maxBuy && buyAmount <= freeCash) {
                  orders.push({
                    side: 'buy',
                    mint,
                    quote_lamports: buyAmount,
                    max_slippage_bps: 1000
                  });
                  totalCost += buyAmount;
                  meta.lastPyramidSlot = now;
                }
              }
            }
          }
        }
      }

      if (orders.length < maxOrdersPerBatch && openPosCount < maxOpen) {
        for (const [mint, tape] of tapes.entries()) {
          if (orders.length >= maxOrdersPerBatch || openPosCount >= maxOpen) break;
          if (state.positions.has(mint)) continue;
          if (now - tape.createSlot < p.minCreateSlots) continue;
          if (now - tape.lastExitSlot < p.cooldownSlots) continue;

          let pendingForMint = false;
          for (const [_, pend] of state.pending) {
            if (pend.order && pend.order.mint === mint) {
              pendingForMint = true;
              break;
            }
          }
          if (pendingForMint) continue;

          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rqSol = BigInt(curve.real_quote_reserves || 0);
          if (rqSol < BigInt(p.minRqSol) || rqSol > BigInt(p.maxRqSol)) continue;

          const recentTrades = tape.trades.filter(t => now - t.slot <= p.lookbackSlots);
          let buyCount = 0;
          const buyers = new Set<string>();
          let netSol = 0n;
          let maxBuySol = 0n;
          let totalBuySol = 0n;
          let olderInflow = 0n;
          let newerInflow = 0n;
          const halfWindow = Math.floor(p.lookbackSlots / 2);

          for (const t of recentTrades) {
            if (t.buy) {
              buyCount++;
              buyers.add(t.user);
              totalBuySol += t.sol;
              if (t.sol > maxBuySol) maxBuySol = t.sol;
              netSol += t.sol;
              if (now - t.slot <= halfWindow) newerInflow += t.sol;
              else olderInflow += t.sol;
            } else {
              netSol -= t.sol;
            }
          }

          if (buyCount < p.minBuys || buyers.size < p.minBuyers || netSol < BigInt(p.minNetSol)) continue;

          const startPrice = tape.trades.length > 0 ? tape.trades[0].price : 0;
          const currentPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (startPrice <= 0) continue;

          const gainPct = ((currentPrice - startPrice) / startPrice) * 100;
          if (gainPct < p.minPriceGainPct || gainPct > p.maxPriceGainPct) continue;

          let windowHigh = 0;
          for (const t of recentTrades) {
            if (t.price > windowHigh) windowHigh = t.price;
          }
          if (windowHigh > 0 && currentPrice < windowHigh * (p.minOfHighPct / 100)) continue;

          if (newerInflow < olderInflow && olderInflow > 0n) continue;

          if (totalBuySol > 0n && Number((maxBuySol * 100n) / totalBuySol) > p.maxLargestBuyerSharePct) continue;

          const buyAmount = BigInt(p.initialBuyLamports);
          const maxBuy = state.maxBuyLamports(mint);
          const freeCash = state.freeCashLamports() - state.txFeeLamports();

          if (buyAmount <= maxBuy && buyAmount <= freeCash && totalCost + buyAmount <= BigInt(p.maxTotalCostLamports)) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: buyAmount,
              max_slippage_bps: 1000
            });
            totalCost += buyAmount;
            openPosCount++;
            tape.entriesCount++;
            positionsMeta.set(mint, {
              peakValueLamports: buyAmount,
              entrySlot: now,
              lastPyramidSlot: now
            });
            break;
          }
        }
      }

      const elapsedSec = (latestSlot - firstSlot) * 1;
      const paceProgress = Math.min(1.0, elapsedSec / p.totalDurationSeconds);
      const targetCoinsNeeded = Math.floor(p.targetCoins * paceProgress);
      const targetFillsNeeded = Math.floor(p.targetFills * paceProgress);

      if ((filledCoins.size < targetCoinsNeeded || filledCount < targetFillsNeeded) && orders.length < maxOrdersPerBatch && openPosCount < maxOpen) {
        let openProbes = 0;
        for (const [_, pend] of state.pending) {
          if (pend.order && pend.order.side === 'buy') openProbes++;
        }
        if (openProbes < 2) {
          for (const [mint, tape] of tapes.entries()) {
            if (state.positions.has(mint)) continue;
            let hasPending = false;
            for (const [_, pend] of state.pending) {
              if (pend.order && pend.order.mint === mint) {
                hasPending = true;
                break;
              }
            }
            if (hasPending) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            const rqSol = BigInt(curve.real_quote_reserves || 0);
            if (rqSol < BigInt(p.minRqSol)) continue;

            const probeAmt = BigInt(p.probeBuyLamports);
            const maxBuy = state.maxBuyLamports(mint);
            const freeCash = state.freeCashLamports() - state.txFeeLamports();

            if (probeAmt <= maxBuy && probeAmt <= freeCash) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: probeAmt,
                max_slippage_bps: 1000
              });
              break;
            }
          }
        }
      }

      return orders;
    }
  };
}

// This module only exports createStrategy and DEFAULT_PARAMS.
// main.ts owns the runBot call.
