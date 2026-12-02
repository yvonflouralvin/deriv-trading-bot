// Détection automatique des zones de support et de résistance.
//
// 1. Points de retournement (pivots) : un sommet (creux) dont le plus haut (plus bas) domine les `pivot`
//    bougies de chaque côté. Un pivot n'est connu que `pivot` bougies après coup (pas de donnée future).
// 2. Regroupement : les pivots dont les prix sont à moins de `tolAtr` × ATR(14) forment une même zone
//    (mesure en ATR : comparable d'un actif à l'autre).
// 3. Score = nombre de touches, avec un bonus pour les touches récentes ; on garde les `maxZones` meilleures
//    zones ayant au moins `minTouches` touches.
// Une zone sous le prix actuel est un support, au-dessus une résistance ; une zone qui contient le prix est « en test ».

import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, SeriesAttachedParameter, Time } from 'lightweight-charts'
import type { Candle } from './api'

export interface ZoneSettings {
  enabled: boolean
  pivot: number        // bougies de chaque côté pour valider un sommet / creux
  tolAtr: number       // largeur de regroupement, en ATR
  minTouches: number
  maxZones: number
  lookback: number     // nombre de bougies analysées
}
export const DEFAULT_ZONES: ZoneSettings = { enabled: false, pivot: 4, tolAtr: 1.0, minTouches: 2, maxZones: 8, lookback: 600 }

export interface Zone {
  low: number
  high: number
  mid: number
  touches: number
  supports: number     // touches par des creux
  resists: number      // touches par des sommets
  first: number        // première touche (temps)
  last: number         // dernière touche (temps)
  score: number
  kind: 'support' | 'resistance' | 'test'
}

function atr(bars: Candle[], n = 14): number {
  if (bars.length < 2) return 0
  let a: number | null = null
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].close
    const tr = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc))
    a = a == null ? tr : (a * (n - 1) + tr) / n
  }
  return a ?? 0
}

export function detectZones(all: Candle[], s: ZoneSettings): Zone[] {
  const bars = all.slice(-Math.max(50, s.lookback))
  if (bars.length < 2 * s.pivot + 20) return []
  const A = atr(bars)
  if (!(A > 0)) return []
  const tol = s.tolAtr * A
  type P = { price: number; time: number; idx: number; hi: boolean }
  const piv: P[] = []
  for (let i = s.pivot; i < bars.length - s.pivot; i++) {
    let isHi = true, isLo = true
    // à gauche : strictement plus haut (bas) ; à droite : au moins égal. Sur un plateau de plusieurs bougies au même
    // niveau (double sommet exact), la première compte comme pivot au lieu qu'aucune ne soit retenue.
    for (let k = i - s.pivot; k <= i + s.pivot; k++) {
      if (k === i) continue
      if (k < i ? bars[k].high >= bars[i].high : bars[k].high > bars[i].high) isHi = false
      if (k < i ? bars[k].low <= bars[i].low : bars[k].low < bars[i].low) isLo = false
      if (!isHi && !isLo) break
    }
    if (isHi) piv.push({ price: bars[i].high, time: bars[i].time, idx: i, hi: true })
    if (isLo) piv.push({ price: bars[i].low, time: bars[i].time, idx: i, hi: false })
  }
  // regroupement glouton par prix croissant
  piv.sort((a, b) => a.price - b.price)
  const groups: P[][] = []
  for (const p of piv) {
    const g = groups[groups.length - 1]
    if (g) {
      const mean = g.reduce((x, q) => x + q.price, 0) / g.length
      if (Math.abs(p.price - mean) <= tol) { g.push(p); continue }
    }
    groups.push([p])
  }
  const n = bars.length
  const last = bars[n - 1].close
  const zones: Zone[] = groups.filter((g) => g.length >= s.minTouches).map((g) => {
    const prices = g.map((q) => q.price)
    const mid = prices.reduce((a, b) => a + b, 0) / prices.length
    let low = Math.min(...prices), high = Math.max(...prices)
    if (high - low < tol * 0.5) { low = mid - tol * 0.25; high = mid + tol * 0.25 }   // épaisseur minimale lisible
    const recency = g.reduce((a, q) => a + 0.5 + q.idx / n, 0)                       // touche récente = jusqu'à 1,5 point
    return {
      low, high, mid, touches: g.length, supports: g.filter((q) => !q.hi).length, resists: g.filter((q) => q.hi).length,
      first: Math.min(...g.map((q) => q.time)), last: Math.max(...g.map((q) => q.time)), score: recency,
      kind: last > high ? 'support' : last < low ? 'resistance' : 'test',
    }
  })
  zones.sort((a, b) => b.score - a.score)
  return zones.slice(0, s.maxZones).sort((a, b) => b.mid - a.mid)
}

// ---- dessin des zones sur le graphique (primitive de série lightweight-charts) ----------------------
type Target = Parameters<IPrimitivePaneRenderer['draw']>[0]

export class ZonesPrimitive implements ISeriesPrimitive<Time> {
  private zones: Zone[] = []
  private p: SeriesAttachedParameter<Time> | null = null
  private view: IPrimitivePaneView

  constructor() {
    this.view = {
      zOrder: () => 'bottom',
      renderer: () => ({ draw: (target: Target) => this.draw(target) }),
    }
  }
  attached(p: SeriesAttachedParameter<Time>) { this.p = p }
  detached() { this.p = null }
  paneViews() { return [this.view] }
  setZones(z: Zone[]) { this.zones = z; this.p?.requestUpdate() }

  private draw(target: Target) {
    const p = this.p
    if (!p || !this.zones.length) return
    const ts = p.chart.timeScale()
    const maxScore = Math.max(...this.zones.map((z) => z.score))
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr, bitmapSize }) => {
      for (const z of this.zones) {
        const yTop = p.series.priceToCoordinate(z.high), yBot = p.series.priceToCoordinate(z.low)
        if (yTop == null || yBot == null) continue
        let x0 = ts.timeToCoordinate(z.first as Time)
        if (x0 == null) x0 = 0 as never
        const strength = 0.35 + 0.65 * (z.score / maxScore)
        const rgb = z.kind === 'support' ? '38,166,154' : z.kind === 'resistance' ? '239,83,80' : '255,183,77'
        const X = Math.max(0, Math.round((x0 as number) * hr)), W = bitmapSize.width - X
        const Y = Math.round(Math.min(yTop, yBot) * vr), H = Math.max(2, Math.round(Math.abs(yBot - yTop) * vr))
        ctx.fillStyle = `rgba(${rgb},${(0.10 + 0.18 * strength).toFixed(2)})`
        ctx.fillRect(X, Y, W, H)
        ctx.fillStyle = `rgba(${rgb},${(0.5 + 0.5 * strength).toFixed(2)})`
        ctx.fillRect(X, Y, W, Math.max(1, Math.round(vr)))
        ctx.fillRect(X, Y + H - Math.max(1, Math.round(vr)), W, Math.max(1, Math.round(vr)))
        ctx.font = `${Math.round(10 * vr)}px sans-serif`
        ctx.textBaseline = 'middle'
        const txt = `${z.kind === 'support' ? 'Support' : z.kind === 'resistance' ? 'Résistance' : 'En test'} · ${z.touches}×`
        const tw = ctx.measureText(txt).width
        ctx.fillStyle = `rgba(${rgb},0.9)`
        ctx.fillText(txt, bitmapSize.width - tw - 8 * hr, Y + H / 2)
      }
    })
  }
}
