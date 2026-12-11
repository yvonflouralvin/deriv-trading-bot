// Loss optimisation (hedge partiel) : quand le trade principal part en perte de `dist` pips, on ouvre une position
// OPPOSÉE de `pct` % de son lot, avec objectif et stop de `dist` pips :
//  - objectif atteint : le hedge est clôturé et un nouveau hedge s'ouvre aussitôt à ce prix, dans le même sens ;
//  - stop atteint (le hedge perd `dist` pips) : il est clôturé ; un nouveau hedge s'ouvrira si le prix revient au
//    niveau où celui-ci avait été ouvert (grille de pas `dist` : −dist, −2·dist, …).
// Le trade principal garde ses propres objectif / stop ; à sa fermeture, le hedge encore ouvert est fermé au même prix.
// Bougie par bougie (pas de détail intra-bougie) : au plus un évènement par hedge et par bougie, stop compté d'abord
// si objectif et stop sont touchés dans la même bougie (prudent), pas de réouverture dans la bougie d'un stop.

import type { Candle } from './api'
import type { ToolSignal } from './signals'

export interface LossOpt { on: boolean; dist: number; pct: number }   // dist en pips de l'outil ; pct = % du lot du trade principal
export const LOSS_OPT_DEFAULT: LossOpt = { on: true, dist: 20, pct: 50 }

const fmt = (x: number) => x.toFixed(x >= 100 ? 3 : 5)

/**
 * Hedges d'un trade principal `m` (entré à la clôture de la bougie i0). `exitIdx` = bougie de sa sortie (-1 s'il est
 * encore ouvert). `bars` : la dernière bougie est en cours de formation (rien n'y est décidé, sauf la sortie du principal).
 */
export function lossOptHedges(bars: Candle[], i0: number, m: ToolSignal, lo: LossOpt, pip: number, exitIdx: number): ToolSignal[] {
  const sign = m.side === 'up' ? 1 : -1, D = lo.dist * pip, lot = Math.round(lo.pct * 10) / 1000
  const out: ToolSignal[] = []
  let h: { s: ToolSignal; X: number; at: number } | null = null
  let trigger = m.price - sign * D                       // niveau d'ouverture du prochain hedge
  const open = (j: number, X: number) => {
    const dir = -sign, n = out.length + 1
    const s: ToolSignal = { time: bars[j].time, side: dir > 0 ? 'up' : 'down', price: X, lot, of: m.time, label: 'Hedge LO',
      detail: `Loss optimisation · hedge n° ${n} (${lo.pct} % du lot) du trade ${m.side === 'up' ? 'acheteur' : 'vendeur'} à ${fmt(m.price)}`,
      tp: X + dir * D, sl: X - dir * D }
    out.push(s); h = { s, X, at: j }
  }
  const close = (j: number, price: number, kind: 'tp' | 'sl' | 'close') => {
    const s = h!.s, dir = s.side === 'up' ? 1 : -1
    s.exit = { time: bars[j].time, price, pips: (dir * (price - s.price)) / pip, kind }
    h = null
  }
  const last = exitIdx >= 0 ? exitIdx : bars.length - 2
  for (let j = i0 + 1; j <= last; j++) {
    const b = bars[j]
    if (j === exitIdx) { if (h) close(j, m.exit!.price, 'close'); break }   // fermeture du trade principal
    const cur = h as { s: ToolSignal; X: number; at: number } | null
    if (cur && cur.at < j) {
      const dir = -sign, tp = cur.s.tp!, sl = cur.s.sl!
      const hitS = dir > 0 ? b.low <= sl : b.high >= sl, hitT = dir > 0 ? b.high >= tp : b.low <= tp
      if (hitS) { trigger = cur.X; close(j, sl, 'sl'); continue }
      if (hitT) { close(j, tp, 'tp'); open(j, tp); continue }
    }
    if (!h) {
      const reached = sign > 0 ? b.low <= trigger : b.high >= trigger
      if (reached) {
        // ouverture au niveau, ou au prix d'ouverture de la bougie si elle a sauté le niveau (écart)
        const X = sign > 0 ? Math.min(trigger, b.open) : Math.max(trigger, b.open)
        open(j, X)
      }
    }
  }
  if (h) (h as { s: ToolSignal }).s.open = exitIdx < 0 || undefined
  return out
}
