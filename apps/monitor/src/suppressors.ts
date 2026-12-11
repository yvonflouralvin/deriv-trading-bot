// Suppresseurs de biais : des indicateurs ajoutés à un outil de signaux qui trade. Chacun a ses conditions « pas
// d'achat » (noBuy) et « pas de vente » (noSell). Quand l'outil donne un signal et qu'un suppresseur est dans une
// de ces conditions à la clôture de la bougie du signal, le trade n'est PAS pris ; il reste marqué sur le graphique
// et son résultat (ce qu'il aurait gagné ou perdu) est compté à part dans le bilan.
// Seuls des indicateurs causaux sont proposés (leur valeur à une bougie ne dépend pas des bougies suivantes).

import type { Candle } from './api'
import { indicatorDef } from './indicators'

/** condition sur la valeur d'une courbe de l'indicateur à la bougie du signal */
export interface SuppCond { op: number; a: number; b: number }
export const COND_OPS = [
  '— (aucune)',
  'valeur > A',
  'valeur < A',
  'valeur entre A et B',
  'valeur hors de A – B',
  'clôture au-dessus de la courbe',
  'clôture en dessous de la courbe',
]

export interface Suppressor {
  uid: string
  id: string                      // indicateur
  params: Record<string, number>
  line: number                    // courbe de l'indicateur utilisée (0 = la première)
  noBuy: SuppCond
  noSell: SuppCond
  on: boolean
}

/** indicateurs proposés : causaux uniquement (pas de lignes de tendance ni de figures tracées après coup) */
export const SUPP_INDICATORS = ['move', 'rsi', 'sma', 'ema', 'bb', 'donchian', 'macd', 'stoch', 'cci', 'roc', 'atr', 'ia', 'ia_mtf']

const NONE: SuppCond = { op: 0, a: 0, b: 0 }
export function newSuppressor(id: string): Suppressor {
  const d = indicatorDef(id)!
  const s: Suppressor = { uid: `sup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, id,
    params: Object.fromEntries(d.params.map((p) => [p.key, p.default])), line: 0, noBuy: { ...NONE }, noSell: { ...NONE }, on: true }
  // valeurs de départ parlantes : RSI suracheté / survendu, IA probabilité de hausse
  if (id === 'rsi') { s.noBuy = { op: 1, a: 70, b: 0 }; s.noSell = { op: 2, a: 30, b: 0 } }
  else if (id === 'ia' || id === 'ia_mtf') { s.noBuy = { op: 2, a: 45, b: 0 }; s.noSell = { op: 1, a: 55, b: 0 } }
  // mouvement déjà fait : pas d'achat si le prix a déjà monté de 2 ATR, pas de vente s'il a déjà baissé de 2 ATR
  else if (id === 'move') { s.noBuy = { op: 1, a: 2, b: 0 }; s.noSell = { op: 2, a: -2, b: 0 } }
  else if (['sma', 'ema'].includes(id)) { s.noBuy = { op: 6, a: 0, b: 0 }; s.noSell = { op: 5, a: 0, b: 0 } }
  return s
}

/** noms des courbes d'un indicateur (calculés sur des bougies fictives ; l'IA n'est pas lancée pour ça) */
const nameCache = new Map<string, string[]>()
export function lineNames(id: string, params: Record<string, number>): string[] {
  if (id === 'ia' || id === 'ia_mtf') return ['probabilité de hausse (%)']
  const key = JSON.stringify([id, params])
  const got = nameCache.get(key)
  if (got) return got
  const d = indicatorDef(id)
  if (!d) return []
  const fake: Candle[] = Array.from({ length: 300 }, (_, i) => {
    const c = 1 + 0.01 * Math.sin(i / 7) + 0.004 * Math.sin(i / 2.3)
    return { time: i * 60, open: c, high: c + 0.002, low: c - 0.002, close: c + 0.001 * Math.cos(i), volume: 1 } as Candle
  })
  const names = d.compute(fake, params, d.colors).lines.filter((l) => l.name).map((l) => l.name)
  nameCache.set(key, names)
  return names
}

const fr = (v: number) => v.toLocaleString('fr-FR', { maximumFractionDigits: 5 })
export function condText(c: SuppCond): string {
  switch (c.op) {
    case 1: return `> ${fr(c.a)}`
    case 2: return `< ${fr(c.a)}`
    case 3: return `entre ${fr(c.a)} et ${fr(c.b)}`
    case 4: return `hors de ${fr(c.a)} – ${fr(c.b)}`
    case 5: return 'clôture au-dessus'
    case 6: return 'clôture en dessous'
    default: return ''
  }
}

export function suppressorLabel(s: Suppressor): string {
  const d = indicatorDef(s.id)
  const name = lineNames(s.id, s.params)[s.line] ?? d?.short ?? s.id
  const parts = [s.noBuy.op ? `pas d'achat si ${condText(s.noBuy)}` : '', s.noSell.op ? `pas de vente si ${condText(s.noSell)}` : ''].filter(Boolean)
  return `${name} : ${parts.join(' · ') || 'aucune condition'}`
}

function hit(c: SuppCond, v: number, close: number): boolean {
  switch (c.op) {
    case 1: return v > c.a
    case 2: return v < c.a
    case 3: return v >= Math.min(c.a, c.b) && v <= Math.max(c.a, c.b)
    case 4: return v < Math.min(c.a, c.b) || v > Math.max(c.a, c.b)
    case 5: return close > v
    case 6: return close < v
    default: return false
  }
}

/**
 * Prépare la vérification sur ces bougies : rend une fonction (indice de la bougie du signal, sens) → raison du
 * blocage, ou null si le trade peut être pris. Les indicateurs sont calculés une fois ; seule leur valeur à la
 * bougie du signal est lue (indicateurs causaux : aucune donnée future).
 */
export function suppressorCheck(list: Suppressor[] | undefined, bars: Candle[]): ((i: number, side: 'up' | 'down') => string | null) | null {
  const act = (list ?? []).filter((s) => s.on && indicatorDef(s.id) && (s.noBuy.op || s.noSell.op))
  if (!act.length || !bars.length) return null
  const prepared = act.map((s) => {
    const d = indicatorDef(s.id)!
    const line = d.compute(bars, s.params, d.colors).lines.filter((l) => l.name || l.data.length)[s.line]
    const at = new Map((line?.data ?? []).map((x) => [x.time, x.value]))
    return { s, at, name: lineNames(s.id, s.params)[s.line] ?? d.short }
  })
  return (i, side) => {
    const b = bars[i]
    if (!b) return null
    for (const { s, at, name } of prepared) {
      const v = at.get(b.time)
      if (v == null || !Number.isFinite(v)) continue          // pas encore de valeur (début de l'historique) : pas de blocage
      const c = side === 'up' ? s.noBuy : s.noSell
      if (hit(c, v, b.close)) return `${side === 'up' ? 'pas d’achat' : 'pas de vente'} : ${name} ${condText(c)} (${fr(Math.round(v * 1e5) / 1e5)})`
    }
    return null
  }
}
