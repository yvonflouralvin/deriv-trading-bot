// Figures chartistes : détection commune à l'outil de signaux « Figures » (étiquette à la cassure) et à
// l'indicateur « Figures (tracé) » (dessin de la figure : sommets, ligne de cou / bords, objectif).
// Causal : une figure n'existe qu'à la clôture de sa cassure ; les sommets / creux ne sont connus que k bougies après.

import type { Candle } from './api'
import { atrSeries, type IndicatorParam } from './indicators'

export interface Pivot { i: number; price: number; hi: boolean }
export interface Pt { i: number; price: number }

export type FigureKind = 'double' | 'triangle' | 'hs' | 'wedge' | 'rect' | 'flag' | 'cup' | 'diamond'

/** familles de figures : clé du paramètre marche / arrêt, libellé */
// (fonctions et non constantes : indicators.ts et figures.ts s'importent mutuellement ; une déclaration de fonction est
// disponible quel que soit l'ordre de chargement des modules)
export function figureFamilies(): [FigureKind, string][] {
  return [
    ['double', 'Double sommet / double creux'], ['triangle', 'Triangles'], ['hs', 'Épaule-tête-épaule (et inversée)'],
    ['wedge', 'Biseaux'], ['rect', 'Rectangles'], ['flag', 'Drapeaux / fanions'], ['cup', 'Tasse avec anse'], ['diamond', 'Diamants'],
  ]
}

/** paramètres de détection communs à l'outil de signaux et à l'indicateur */
export function figureParams(): IndicatorParam[] {
  return [
    ...figureFamilies().map(([key, label]) => ({ key, label: `${label} (1 = oui)`, default: 1, min: 0, max: 1, step: 1 })),
    { key: 'pivot', label: 'Sommets / creux : bougies de chaque côté', default: 3, min: 1, max: 20 },
    { key: 'tol', label: 'Écart max entre 2 sommets « égaux » (× ATR)', default: 0.5, min: 0.1, max: 3, step: 0.1 },
    { key: 'height', label: 'Hauteur minimum (× ATR)', default: 1.5, min: 0.5, max: 10, step: 0.1 },
    { key: 'mast', label: 'Drapeau : mât minimum (× ATR)', default: 3, min: 1, max: 20, step: 0.5 },
    { key: 'wait', label: 'Attente max de la cassure (bougies)', default: 20, min: 1, max: 200 },
    { key: 'atr', label: 'ATR : période', default: 14, min: 2, max: 200 },
  ]
}

export interface Figure {
  kind: FigureKind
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
  // outils / indicateurs enregistrés avant l'ajout d'une famille : paramètre absent = valeur par défaut
  p = { ...Object.fromEntries(figureParams().map((q) => [q.key, q.default])), ...p }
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
  const lineAt = (p0: Pt, p1: Pt, x: number) => p0.price + ((p1.price - p0.price) * (x - p0.i)) / (p1.i - p0.i)
  // suite alternée sommet / creux (deux sommets de suite : on garde le plus haut ; deux creux : le plus bas), construite
  // pas à pas : chaque état est mémorisé avec l'instant où il est connu (`from`) et celui où son dernier point est
  // remplacé par un sommet / creux plus extrême (`until`) -> aucune figure ne dépend d'un point connu plus tard.
  const Z: Pivot[] = [], states: { w: Pivot[]; from: number }[] = [], replaced = new Map<Pivot, number>()
  for (const q of P) {
    const last = Z[Z.length - 1]
    if (last && last.hi === q.hi) {
      if (!(q.hi ? q.price > last.price : q.price < last.price)) continue
      replaced.set(last, q.i + k); Z[Z.length - 1] = q
    } else Z.push(q)
    states.push({ w: Z.slice(-6), from: q.i + k })
  }
  const windows = (n: number) => states.filter((x) => x.w.length >= n)
    .map((x) => ({ w: x.w.slice(-n), from: x.from, until: replaced.get(x.w[x.w.length - 1]) ?? Infinity }))
  /** première clôture de cassure entre `from` et `from + wait` ; `cancel` : figure invalidée */
  const breakout = (from: number, test: (j: number) => 'up' | 'down' | null, cancel?: (j: number) => boolean) => {
    for (let j = Math.max(1, from); j < Math.min(b.length, from + p.wait); j++) {
      if (cancel?.(j)) return null
      const d = test(j)
      if (d) return { j, d }
    }
    return null
  }

  // épaule-tête-épaule : sommet – creux – TÊTE – creux – sommet, épaules de hauteur voisine, tête plus haute d'au moins
  // `tol` ATR ; ligne de cou = droite des deux creux ; confirmé par une clôture au-delà de la ligne de cou
  if (p.hs) {
    for (const { w, from, until } of windows(5)) {
      const [s1, n1, hd, n2, s2] = w, top = s1.hi, at = A[s2.i]
      if (at == null) continue
      const sgn = top ? 1 : -1
      if (sgn * (hd.price - Math.max(sgn * s1.price, sgn * s2.price) * sgn) < p.tol * at) continue
      if (Math.abs(s1.price - s2.price) > 2 * p.tol * at) continue
      const height = sgn * (hd.price - lineAt(n1, n2, hd.i))
      if (height < p.height * at) continue
      const r = breakout(from,
        (j) => (sgn * (b[j].close - lineAt(n1, n2, j)) < 0 ? (top ? 'down' : 'up') : null),
        (j) => j >= until || (top ? b[j].high > hd.price : b[j].low < hd.price))
      if (!r) continue
      const neck = lineAt(n1, n2, r.j), target = neck - sgn * height
      const label = top ? 'ETE' : 'ETE inversée'
      push(`h${hd.i}`, { kind: 'hs', label, side: r.d, start: s1.i, j: r.j, target, stop: s2.price,
        shape: [s1, n1, hd, n2, s2].map((x) => ({ i: x.i, price: x.price })), line: [{ i: n1.i, price: n1.price }, { i: r.j, price: neck }],
        detail: `${label} · tête ${px(hd.price)} · ligne de cou ${px(neck)} · objectif ${px(target)} · stop ${px(s2.price)}` })
    }
  }

  // diamant : élargissement (sommet plus haut, creux plus bas) puis resserrement ; cassure d'un des deux bords finaux
  if (p.diamond) {
    for (const { w, from, until } of windows(6)) {
      const H = w.filter((x) => x.hi), L = w.filter((x) => !x.hi), last = w[5], at = A[last.i]
      if (at == null || H.length !== 3 || L.length !== 3 || last.i - w[0].i > 80) continue
      const f = 0.3 * at
      if (!(H[1].price > H[0].price + f && H[1].price > H[2].price + f && L[1].price < L[0].price - f && L[1].price < L[2].price - f)) continue
      const height = H[1].price - L[1].price
      if (height < p.height * at) continue
      const r = breakout(from, (j) => {
        const a = A[j] ?? at
        return b[j].close > lineAt(H[1], H[2], j) + 0.1 * a ? 'up' : b[j].close < lineAt(L[1], L[2], j) - 0.1 * a ? 'down' : null
      }, (j) => j >= until || lineAt(H[1], H[2], j) - lineAt(L[1], L[2], j) < 0.3 * (A[j] ?? at))   // bords déjà croisés
      if (!r) continue
      const up = lineAt(H[1], H[2], r.j), lo = lineAt(L[1], L[2], r.j)
      const target = r.d === 'up' ? up + height : lo - height, stop = r.d === 'up' ? L[2].price : H[2].price
      push(`m${H[1].i}-${L[1].i}`, { kind: 'diamond', label: r.d === 'up' ? 'Diamant ↑' : 'Diamant ↓', side: r.d, start: w[0].i, j: r.j, target, stop,
        shape: [...H.map((x) => ({ i: x.i, price: x.price })), { i: r.j, price: up }],
        line: [...L.map((x) => ({ i: x.i, price: x.price })), { i: r.j, price: lo }],
        detail: `Diamant, cassure ${r.d === 'up' ? 'haussière' : 'baissière'} · objectif ${px(target)} · stop ${px(stop)}` })
    }
  }

  // biseaux (deux droites inclinées dans le même sens qui se resserrent) et rectangles (deux droites horizontales),
  // sur les deux derniers sommets et les deux derniers creux connus, comme les triangles
  if (p.wedge || p.rect) {
    for (let i = 2 * k + 10; i < b.length; i++) {
      const at = A[i]
      if (at == null) continue
      const hs = highs.filter((x) => x.i + k <= i - 1).slice(-2), ls = lows.filter((x) => x.i + k <= i - 1).slice(-2)
      if (hs.length < 2 || ls.length < 2 || i - Math.min(hs[0].i, ls[0].i) > 60) continue
      const dh = hs[1].price - hs[0].price, dl = ls[1].price - ls[0].price, flat = 0.3 * at
      const sh = dh / (hs[1].i - hs[0].i), sl = dl / (ls[1].i - ls[0].i)
      const top = lineAt(hs[0], hs[1], i), bot = lineAt(ls[0], ls[1], i)
      const ptop = lineAt(hs[0], hs[1], i - 1), pbot = lineAt(ls[0], ls[1], i - 1)
      const start = Math.min(hs[0].i, ls[0].i), key = `${hs[0].i}-${hs[1].i}-${ls[0].i}-${ls[1].i}`
      const upB = b[i].close > top + 0.1 * at && b[i - 1].close <= ptop + 0.1 * at
      const dnB = b[i].close < bot - 0.1 * at && b[i - 1].close >= pbot - 0.1 * at
      const geo = { start, j: i, shape: [{ i: hs[0].i, price: hs[0].price }, { i, price: top }], line: [{ i: ls[0].i, price: ls[0].price }, { i, price: bot }] }
      if (p.wedge && top - bot > 0.3 * at) {
        const h0 = lineAt(hs[0], hs[1], start) - lineAt(ls[0], ls[1], start)
        if (dh > flat && dl > flat && sh < sl && dnB)                                           // biseau ascendant -> baisse
          push(`w${key}`, { ...geo, kind: 'wedge', label: 'Biseau ascendant ↓', side: 'down', target: bot - h0, stop: top,
            detail: `Biseau ascendant, cassure baissière · bord bas ${px(bot)} · objectif ${px(bot - h0)} · stop ${px(top)}` })
        else if (dh < -flat && dl < -flat && sh < sl && upB)                                    // biseau descendant -> hausse
          push(`w${key}`, { ...geo, kind: 'wedge', label: 'Biseau descendant ↑', side: 'up', target: top + h0, stop: bot,
            detail: `Biseau descendant, cassure haussière · bord haut ${px(top)} · objectif ${px(top + h0)} · stop ${px(bot)}` })
      }
      if (p.rect && Math.abs(dh) <= flat && Math.abs(dl) <= flat) {
        const rt = Math.max(hs[0].price, hs[1].price), rb = Math.min(ls[0].price, ls[1].price), h = rt - rb
        if (h < p.height * at || i - start < 10) continue
        const rg = { ...geo, shape: [{ i: start, price: rt }, { i, price: rt }], line: [{ i: start, price: rb }, { i, price: rb }] }
        if (b[i].close > rt + 0.1 * at && b[i - 1].close <= rt + 0.1 * at)
          push(`r${key}`, { ...rg, kind: 'rect', label: 'Rectangle ↑', side: 'up', target: rt + h, stop: rb,
            detail: `Rectangle ${px(rb)} – ${px(rt)}, cassure haussière · objectif ${px(rt + h)} · stop ${px(rb)}` })
        else if (b[i].close < rb - 0.1 * at && b[i - 1].close >= rb - 0.1 * at)
          push(`r${key}`, { ...rg, kind: 'rect', label: 'Rectangle ↓', side: 'down', target: rb - h, stop: rt,
            detail: `Rectangle ${px(rb)} – ${px(rt)}, cassure baissière · objectif ${px(rb - h)} · stop ${px(rt)}` })
      }
    }
  }

  // drapeau / fanion : mât (mouvement d'au moins `mast` ATR en 12 bougies au plus), puis consolidation courte (4 à `wait`
  // bougies) qui reprend moins de la moitié du mât ; cassure dans le sens du mât. Fanion si la consolidation se resserre.
  if (p.flag) {
    for (let i = 20; i < b.length; i++) {
      const at = A[i]
      if (at == null) continue
      for (let L = 4; L <= Math.min(p.wait, 30); L++) {
        const s = i - L
        if (s < 13) break
        let found = false
        for (const bull of [true, false]) {
          const ext = bull ? b[s].high : b[s].low
          let mi = s, base = ext
          for (let q = s - 12; q < s; q++) if (bull ? b[q].low < base : b[q].high > base) { base = bull ? b[q].low : b[q].high; mi = q }
          const mast = Math.abs(ext - base)
          if (mast < p.mast * at) continue
          let ch = -Infinity, cl = Infinity
          for (let q = s + 1; q < i; q++) { ch = Math.max(ch, b[q].high); cl = Math.min(cl, b[q].low) }
          if (bull ? ch > ext || cl < ext - 0.5 * mast : cl < ext || ch > ext + 0.5 * mast) continue
          if (ch - cl > 0.5 * mast) continue
          const brk = bull ? b[i].close > ext && b[i - 1].close <= ext : b[i].close < ext && b[i - 1].close >= ext
          if (!brk) continue
          const half = Math.floor((s + 1 + i) / 2)
          let r1 = 0, r2 = 0
          { let h = -Infinity, l = Infinity; for (let q = s + 1; q < half; q++) { h = Math.max(h, b[q].high); l = Math.min(l, b[q].low) } r1 = h - l }
          { let h = -Infinity, l = Infinity; for (let q = half; q < i; q++) { h = Math.max(h, b[q].high); l = Math.min(l, b[q].low) } r2 = h - l }
          const name = r2 < 0.6 * r1 ? 'Fanion' : 'Drapeau'
          const target = bull ? ext + mast : ext - mast, stop = bull ? cl : ch
          push(`f${s}`, { kind: 'flag', label: `${name} ${bull ? '↑' : '↓'}`, side: bull ? 'up' : 'down', start: mi, j: i, target, stop,
            shape: [{ i: mi, price: base }, { i: s, price: ext }, { i, price: ext }], line: [{ i: s, price: bull ? cl : ch }, { i, price: bull ? cl : ch }],
            detail: `${name} ${bull ? 'haussier' : 'baissier'} · mât ${px(mast)} · cassure ${px(ext)} · objectif ${px(target)} · stop ${px(stop)}` })
          found = true
        }
        if (found) break
      }
    }
  }

  // tasse avec anse : deux sommets (bords) au même niveau à au moins 15 bougies d'écart, creux arrondi entre les deux
  // (au moins 25 % des bougies dans le tiers bas), puis anse : repli de moins d'un tiers de la profondeur ; cassure du bord
  if (p.cup) {
    for (let m = 1; m < highs.length; m++) {
      const c = highs[m], at = A[c.i]
      if (at == null) continue
      // bord gauche : sommet antérieur au même niveau, tous les sommets intermédiaires étant plus bas que les deux bords
      let a: Pivot | null = null, between = -Infinity
      for (let n = m - 1; n >= 0 && c.i - highs[n].i <= 150; n--) {
        const x = highs[n]
        if (c.i - x.i >= 15 && Math.abs(x.price - c.price) <= p.tol * at && between < Math.min(x.price, c.price)) { a = x; break }
        between = Math.max(between, x.price)
      }
      if (!a) continue
      let lo = Infinity, li = a.i
      for (let q = a.i; q <= c.i; q++) if (b[q].low < lo) { lo = b[q].low; li = q }
      const rim = Math.max(a.price, c.price), depth = rim - lo
      if (depth < p.height * at || li - a.i < (c.i - a.i) / 4 || c.i - li < (c.i - a.i) / 4) continue
      let bottom = 0
      for (let q = a.i; q <= c.i; q++) if (b[q].low <= lo + depth / 3) bottom++
      if (bottom < 0.25 * (c.i - a.i + 1)) continue                                          // creux en V : pas une tasse
      const from = c.i + Math.max(k, 3)
      let hl = Infinity
      for (let q = c.i; q < Math.min(b.length, from); q++) hl = Math.min(hl, b[q].low)
      if (hl < rim - depth / 3) continue
      const r = breakout(from, (j) => (b[j].close > rim && b[j - 1].close <= rim ? 'up' : null),
        (j) => { hl = Math.min(hl, b[j - 1].low); return hl < rim - depth / 3 })
      if (!r) continue
      const q1 = Math.round(a.i + (li - a.i) / 2), q3 = Math.round(li + (c.i - li) / 2)
      const target = rim + depth
      push(`c${a.i}-${c.i}`, { kind: 'cup', label: 'Tasse avec anse', side: 'up', start: a.i, j: r.j, target, stop: hl,
        shape: [{ i: a.i, price: a.price }, { i: q1, price: b[q1].low }, { i: li, price: lo }, { i: q3, price: b[q3].low }, { i: c.i, price: c.price },
                { i: r.j, price: rim }],
        line: [{ i: a.i, price: rim }, { i: r.j, price: rim }],
        detail: `Tasse avec anse · bord ${px(rim)} · profondeur ${px(depth)} · objectif ${px(target)} · stop ${px(hl)}` })
    }
  }
  return out.sort((x, y) => x.j - y.j)
}
