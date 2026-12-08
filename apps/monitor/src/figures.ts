// Figures chartistes : détection commune à l'outil de signaux « Figures » (étiquette à la cassure) et à
// l'indicateur « Figures (tracé) » (dessin de la figure : sommets, ligne de cou / bords, objectif).
// Causal : une figure n'existe qu'à la clôture de sa cassure ; les sommets / creux ne sont connus que k bougies après.

import type { Candle } from './api'
import { atrSeries } from './indicators'

export interface Pivot { i: number; price: number; hi: boolean }
export interface Pt { i: number; price: number }

export interface Figure {
  kind: 'double' | 'triangle'
  label: string
  side: 'up' | 'down'
  detail: string
  start: number                // première bougie de la figure
  j: number                    // bougie de la cassure (confirmation)
  shape: Pt[]                  // double : sommet – creux intermédiaire – sommet ; triangle : bord haut
  line: Pt[]                   // double : ligne de cou jusqu'à la cassure ; triangle : bord bas
  target: number
  stop: number
}

const px = (x: number) => x.toFixed(x >= 100 ? 3 : 5)

/** Sommets / creux : plus haut (bas) que les k bougies de chaque côté. Connu seulement k bougies après coup. */
export function pivots(b: Candle[], k: number): Pivot[] {
  const out: Pivot[] = []
  for (let i = k; i < b.length - k; i++) {
    let hi = true, lo = true
    for (let j = i - k; j <= i + k && (hi || lo); j++) {
      if (j === i) continue
      if (j < i ? b[j].high >= b[i].high : b[j].high > b[i].high) hi = false
      if (j < i ? b[j].low <= b[i].low : b[j].low < b[i].low) lo = false
    }
    if (hi) out.push({ i, price: b[i].high, hi: true })
    if (lo) out.push({ i, price: b[i].low, hi: false })
  }
  return out
}

/** Figures confirmées par une clôture de cassure ; objectif = hauteur reportée, stop = au-delà de la figure. */
export function detectFigures(b: Candle[], p: Record<string, number>): Figure[] {
  const k = Math.max(1, Math.round(p.pivot)), A = atrSeries(b, p.atr), P = pivots(b, k), out: Figure[] = []
  const highs = P.filter((x) => x.hi), lows = P.filter((x) => !x.hi)
  const used = new Set<string>()
  const push = (key: string, f: Figure) => { if (!used.has(key)) { used.add(key); out.push(f) } }
  // double sommet / creux : deux pivots proches, séparés d'au moins 6 bougies, creux / pic intermédiaire assez profond ;
  // confirmé quand une clôture franchit ce creux / pic (ligne de cou) dans les `wait` bougies
  if (p.double) {
    for (const [list, top] of [[highs, true], [lows, false]] as const) {
      for (let m = 1; m < list.length; m++) {
        const a = list[m - 1], c = list[m], at = A[c.i]
        if (at == null || c.i - a.i < 6 || Math.abs(a.price - c.price) > p.tol * at) continue
        let neck = top ? Infinity : -Infinity, ni = a.i
        for (let j = a.i; j <= c.i; j++) {
          const v = top ? b[j].low : b[j].high
          if (top ? v < neck : v > neck) { neck = v; ni = j }
        }
        const ext = top ? Math.max(a.price, c.price) : Math.min(a.price, c.price)
        const height = Math.abs(ext - neck)
        if (height < p.height * at) continue
        for (let j = c.i + k; j < Math.min(b.length, c.i + k + p.wait); j++) {
          if (top ? b[j].high > ext : b[j].low < ext) break                                  // figure annulée
          if (top ? b[j].close < neck : b[j].close > neck) {
            const target = top ? neck - height : neck + height
            const label = top ? 'Double sommet' : 'Double creux'
            const shape = [{ i: a.i, price: a.price }, ...(ni > a.i && ni < c.i ? [{ i: ni, price: neck }] : []), { i: c.i, price: c.price }]
            push(`d${a.i}-${c.i}`, { kind: 'double', label, side: top ? 'down' : 'up', start: a.i, j, target, stop: ext, shape,
              line: [{ i: a.i, price: neck }, { i: j, price: neck }],
              detail: `${label} · ligne de cou ${px(neck)} · objectif ${px(target)} · stop ${px(ext)}` })
            break
          }
        }
      }
    }
  }
  // triangles : deux derniers sommets et deux derniers creux connus ; cassure d'une des deux droites
  if (p.triangle) {
    for (let i = 2 * k + 10; i < b.length; i++) {
      const at = A[i]
      if (at == null) continue
      const hs = highs.filter((x) => x.i + k <= i - 1).slice(-2), ls = lows.filter((x) => x.i + k <= i - 1).slice(-2)
      if (hs.length < 2 || ls.length < 2 || i - Math.min(hs[0].i, ls[0].i) > 60) continue
      const dh = hs[1].price - hs[0].price, dl = ls[1].price - ls[0].price, flat = 0.3 * at
      const kind = dh < -flat && dl > flat ? 'symétrique' : Math.abs(dh) <= flat && dl > flat ? 'ascendant' : dh < -flat && Math.abs(dl) <= flat ? 'descendant' : null
      if (!kind) continue
      const lineAt = (p0: Pivot, p1: Pivot, x: number) => p0.price + ((p1.price - p0.price) * (x - p0.i)) / (p1.i - p0.i)
      const top = lineAt(hs[0], hs[1], i), bot = lineAt(ls[0], ls[1], i)
      if (top - bot < 0.5 * at) continue                                                       // triangle déjà refermé
      const key = `t${hs[0].i}-${hs[1].i}-${ls[0].i}-${ls[1].i}`
      const height = Math.max(hs[0].price, hs[1].price) - Math.min(ls[0].price, ls[1].price)
      const prevTop = lineAt(hs[0], hs[1], i - 1), prevBot = lineAt(ls[0], ls[1], i - 1)
      const geo = {
        kind: 'triangle' as const, start: Math.min(hs[0].i, ls[0].i), j: i,
        shape: [{ i: hs[0].i, price: hs[0].price }, { i, price: top }],
        line: [{ i: ls[0].i, price: ls[0].price }, { i, price: bot }],
      }
      if (b[i].close > top + 0.1 * at && b[i - 1].close <= prevTop + 0.1 * at)
        push(key, { ...geo, label: 'Triangle ↑', side: 'up', target: top + height, stop: bot,
          detail: `Triangle ${kind}, cassure haussière · bord haut ${px(top)} · objectif ${px(top + height)} · stop ${px(bot)}` })
      else if (b[i].close < bot - 0.1 * at && b[i - 1].close >= prevBot - 0.1 * at)
        push(key, { ...geo, label: 'Triangle ↓', side: 'down', target: bot - height, stop: top,
          detail: `Triangle ${kind}, cassure baissière · bord bas ${px(bot)} · objectif ${px(bot - height)} · stop ${px(top)}` })
    }
  }
  return out.sort((x, y) => x.j - y.j)
}
