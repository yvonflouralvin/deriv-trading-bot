// Projection : superposer un autre actif sur le graphique pour comparer les mouvements, et mesurer leur corrélation.
// La corrélation est calculée sur les VARIATIONS bougie à bougie (rendements), jamais sur les prix : deux prix qui
// montent tous les deux paraissent toujours « corrélés » sans que leurs mouvements soient liés.

import type { Candle } from './api'

export interface ProjectionInstance {
  uid: string
  symbol: string
  label: string
  color: string
  mode: 'line' | 'candles'
  scale: 'overlay' | 'left'     // overlay = échelle propre ajustée à la zone visible ; left = axe de gauche
  invert: boolean               // 1 / prix (ex. DXY face à EUR/USD)
  visible: boolean
}

export interface LagCorr { k: number; r: number; n: number }

export interface ProjectionStats {
  uid: string
  symbol: string
  tf: number
  n: number                     // variations communes utilisées
  r: number                     // corrélation sur tout l'historique commun
  lo: number; hi: number        // intervalle à 95 % (Fisher)
  recent: { n: number; r: number; lo: number; hi: number } | null   // 100 dernières variations communes
  lags: LagCorr[]               // k > 0 : l'actif projeté bouge k bougies AVANT l'actif du graphique
}

const COLORS = ['#ffb74d', '#ba68c8', '#4dd0e1', '#f06292', '#aed581', '#90a4ae']

export function newProjection(symbol: string, label: string, used: ProjectionInstance[]): ProjectionInstance {
  const color = COLORS.find((c) => !used.some((u) => u.color === c)) ?? COLORS[used.length % COLORS.length]
  return { uid: `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, symbol, label, color,
           mode: 'line', scale: 'overlay', invert: false, visible: true }
}

/** Bougies inversées (1 / prix) : le plus haut devient le plus bas. */
export function invertBars(b: Candle[]): Candle[] {
  return b.map((x) => ({ ...x, open: 1 / x.open, high: 1 / x.low, low: 1 / x.high, close: 1 / x.close }))
}

function pearson(x: number[], y: number[]): number {
  const n = x.length
  if (n < 3) return NaN
  const mx = x.reduce((a, v) => a + v, 0) / n, my = y.reduce((a, v) => a + v, 0) / n
  let sxy = 0, sxx = 0, syy = 0
  for (let i = 0; i < n; i++) { const a = x[i] - mx, b = y[i] - my; sxy += a * b; sxx += a * a; syy += b * b }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN
}

/** intervalle de confiance à 95 % d'une corrélation (transformation de Fisher) */
function fisher(r: number, n: number): [number, number] {
  if (!(n > 3) || !Number.isFinite(r)) return [NaN, NaN]
  const z = Math.atanh(Math.max(-0.999999, Math.min(0.999999, r))), e = 1.96 / Math.sqrt(n - 3)
  return [Math.tanh(z - e), Math.tanh(z + e)]
}

/**
 * Variations communes : pour chaque bougie du graphique dont l'heure ET celle de la bougie précédente existent
 * aussi chez l'actif projeté (mêmes heures d'ouverture : pas de variation à cheval sur une fermeture de marché).
 */
export function commonReturns(main: Candle[], other: Candle[], invert: boolean): { t: number[]; a: number[]; b: number[] } {
  const o = new Map(other.map((x) => [x.time, x.close]))
  const t: number[] = [], a: number[] = [], b: number[] = []
  for (let i = 1; i < main.length; i++) {
    const c1 = o.get(main[i].time), c0 = o.get(main[i - 1].time)
    if (c1 == null || c0 == null || c0 <= 0 || c1 <= 0 || main[i - 1].close <= 0) continue
    t.push(main[i].time)
    a.push(Math.log(main[i].close / main[i - 1].close))
    b.push((invert ? -1 : 1) * Math.log(c1 / c0))
  }
  return { t, a, b }
}

export function projectionStats(uid: string, symbol: string, tf: number, main: Candle[], other: Candle[], invert: boolean): ProjectionStats {
  const { a, b } = commonReturns(main, other, invert)
  const r = pearson(a, b), [lo, hi] = fisher(r, a.length)
  let recent: ProjectionStats['recent'] = null
  if (a.length >= 30) {
    const m = Math.min(100, a.length), rr = pearson(a.slice(-m), b.slice(-m)), [l2, h2] = fisher(rr, m)
    recent = { n: m, r: rr, lo: l2, hi: h2 }
  }
  // décalages : corr(variation du graphique en t, variation projetée en t - k), sur des variations consécutives
  const lags: LagCorr[] = []
  for (let k = -5; k <= 5; k++) {
    const x: number[] = [], y: number[] = []
    for (let i = Math.max(0, k); i < a.length && i - k < a.length; i++) {
      if (i - k < 0) continue
      x.push(a[i]); y.push(b[i - k])
    }
    lags.push({ k, r: pearson(x, y), n: x.length })
  }
  return { uid, symbol, tf, n: a.length, r, lo, hi, recent, lags }
}

/** lecture en français d'une corrélation et de sa marge d'erreur */
export function corrText(r: number, lo: number, hi: number): string {
  if (!Number.isFinite(r)) return 'pas assez de données'
  if (lo <= 0 && hi >= 0) return 'aucun lien mesurable (dans le bruit)'
  const s = Math.abs(r), sens = r > 0 ? 'dans le même sens' : 'en sens opposé'
  const force = s >= 0.7 ? 'très forte' : s >= 0.5 ? 'forte' : s >= 0.3 ? 'modérée' : 'faible'
  return `corrélation ${force}, ${sens}`
}

/** Avance détectable : un décalage non nul nettement plus corrélé que les autres décalages (au-delà du bruit). */
export function leadText(s: ProjectionStats, label: string, main: string): string {
  const others = s.lags.filter((l) => l.k !== 0 && Number.isFinite(l.r))
  if (!others.length) return ''
  const best = others.reduce((m, l) => (Math.abs(l.r) > Math.abs(m.r) ? l : m))
  const noise = 1.96 / Math.sqrt(Math.max(4, best.n))
  // au-delà du bruit ET au moins 0,1 : sur des milliers de bougies, une corrélation de 0,05 est « significative » mais inutile
  const need = Math.max(noise, 0.1)
  if (Math.abs(best.r) < need) return `Aucune avance utile : ni ${label} ni ${main} ne bougent avant l'autre (décalages de 1 à 5 bougies : |r| ≤ ${Math.abs(best.r).toFixed(2)}, sous le seuil de ${need.toFixed(2)}).`
  const who = best.k > 0 ? `${label} bouge ${best.k} bougie(s) avant ${main}` : `${main} bouge ${-best.k} bougie(s) avant ${label}`
  return `Lien décalé détecté : ${who} (r = ${best.r.toFixed(2)}, seuil ${need.toFixed(2)}). À confirmer : sur 10 décalages testés, l'un peut dépasser le seuil par hasard.`
}
