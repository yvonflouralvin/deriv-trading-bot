// Caractéristiques des actifs et calcul « combien aurais-je gagné ? ».
// Mêmes conventions que le simulateur du serveur (services/api/sim.py).

import type { CommissionMode } from './api'

export const isForex = (s: string) => s.startsWith('frx') && s.length === 9
export const lotSize = (s: string) => (['frxXAUUSD', 'frxXAGUSD', 'frxXPTUSD', 'frxXPDUSD'].includes(s) ? 100 : isForex(s) ? 100_000 : 1)
export const pipSize = (s: string) => (isForex(s) && !s.startsWith('frxX') ? (s.endsWith('JPY') ? 0.01 : 0.0001) : 0.01)
/** 1 unité de la devise de cotation = facteur USD (exact pour XXX/USD et USD/XXX ; ≈ 1 pour les paires croisées) */
export const usdFactor = (s: string, px: number) => (isForex(s) && s.slice(3, 6) === 'USD' ? 1 / px : 1)
export const isCrossPair = (s: string) => isForex(s) && s.slice(3, 6) !== 'USD' && s.slice(6, 9) !== 'USD'

export interface FeeModel {
  leverage: number
  commission_mode: CommissionMode
  commission_value: number
}
export const DERIV_FEES: FeeModel = { leverage: 100, commission_mode: 'pct', commission_value: 0.024 }

export interface TradeCalc {
  units: number
  pips: number             // mouvement en pips (signé : positif = hausse)
  gross: number            // gain brut d'un ACHAT de price0 vers price1 (USD) ; une vente = −gross
  commission: number       // commission totale aller-retour (USD)
  netBuy: number
  netSell: number
  margin: number           // marge immobilisée à l'entrée (USD)
  pipValue: number         // valeur d'un pip pour ce volume (USD)
  approx: boolean          // conversion USD approximative (paire croisée)
}

export function tradeCalc(symbol: string, price0: number, price1: number, lots: number, fees: FeeModel = DERIV_FEES): TradeCalc {
  const units = lots * lotSize(symbol)
  const f = usdFactor(symbol, price1)
  const gross = (price1 - price0) * units * f
  const notional = units * price0 * usdFactor(symbol, price0)
  const commission = fees.commission_mode === 'pct' ? (notional * fees.commission_value) / 100
    : fees.commission_mode === 'per_lot' ? 2 * lots * fees.commission_value : 0
  return {
    units, pips: (price1 - price0) / pipSize(symbol), gross, commission,
    netBuy: gross - commission, netSell: -gross - commission,
    margin: notional / Math.max(1, fees.leverage), pipValue: units * pipSize(symbol) * f, approx: isCrossPair(symbol),
  }
}

export const MEASURE_KINDS = new Set(['price-range', 'date-and-price-range'])

export const usd = (v: number) => `${v < 0 ? '−' : v > 0 ? '+' : ''}${Math.abs(v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`
