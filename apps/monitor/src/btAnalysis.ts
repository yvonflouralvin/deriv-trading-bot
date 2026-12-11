// Analyse « réussites / échecs » d'un backtest : chaque décision (trade, trade + ses hedges de loss optimisation, ou
// cycle de hedging) est décrite par les conditions au moment de l'entrée (connues à la clôture de la bougie du
// signal, aucune donnée future), puis on compare gagnants et perdants condition par condition, sur la période
// ancienne (70 % des décisions) et la récente (30 %). Un petit modèle (régression logistique) cherche aussi des
// combinaisons ; il est comparé au même modèle entraîné sur des résultats mélangés (hasard).

import type { Candle } from './api'
import type { ToolSignal } from './signals'
import { atrSeries, rsiSeries, sma } from './indicators'
import { newSuppressor, type Suppressor } from './suppressors'
import { newMoneyRule, type MoneyRule } from './moneyManagement'

export interface Decision {
  i: number                       // bougie du signal
  time: number                    // ouverture de la bougie du signal
  side: 'up' | 'down'
  net: number                     // résultat net en $ (trade et ses hedges / cycle complet), commission comprise
  f: Record<string, number>       // caractéristiques numériques à l'entrée (NaN si inconnues)
}

/** regroupe les trades clôturés en décisions ; `money[k]` = résultat net en $ de `exits[k]` */
export function decisions(bars: Candle[], tf: number, exits: ToolSignal[], money: number[]): Decision[] {
  const idx = new Map(bars.map((b, i) => [b.time, i]))
  const groups = new Map<string, { anchor: ToolSignal | null; net: number }>()
  exits.forEach((x, k) => {
    const cyc = /^Cycle \d+/.exec(x.detail)?.[0]
    const key = x.of != null ? `t${x.of}` : cyc ?? `t${x.time}${x.side}`
    const g = groups.get(key) ?? { anchor: null, net: 0 }
    g.net += money[k]
    const isAnchor = x.of == null && (!cyc || x.label === 'Entrée')
    if (isAnchor && (!g.anchor || x.time < g.anchor.time)) g.anchor = x
    groups.set(key, g)
  })
  let F = featCache.get(bars)
  if (!F || F.tf !== tf) { F = { tf, fn: features(bars, tf) }; featCache.set(bars, F) }
  const out: Decision[] = []
  for (const g of groups.values()) {
    if (!g.anchor) continue
    const i = idx.get(g.anchor.time)
    if (i == null) continue
    const s = g.anchor.side === 'up' ? 1 : -1
    const f = F.fn(i, s)
    out.push({ i, time: g.anchor.time, side: g.anchor.side, net: g.net, f })
  }
  out.sort((a, b) => a.time - b.time)
  // résultat de la décision précédente (connu seulement s'il était clôturé avant l'entrée : approximation = la précédente)
  out.forEach((d, k) => { d.f.prev = k ? (out[k - 1].net > 0 ? 1 : -1) : NaN })
  return out
}

const featCache = new WeakMap<Candle[], { tf: number; fn: ReturnType<typeof features> }>()

/** tendance d'une UT supérieure (bougies regroupées à partir de celles du backtest, CLÔTURÉES seulement) : +1 / −1 / NaN */
function higherTrend(bars: Candle[], tf: number, tf2: number): number[] {
  const out: number[] = new Array(bars.length).fill(NaN)
  if (tf2 <= tf) return out
  const closes: number[] = []
  let cur = -1, last = NaN
  for (let i = 0; i < bars.length; i++) {
    const bucket = Math.floor(bars[i].time / tf2)
    if (bucket !== cur) { if (cur >= 0) closes.push(last); cur = bucket }
    last = bars[i].close
    // la bougie supérieure en cours est complète si cette bougie est sa dernière
    const done = Math.floor((bars[i].time + tf) / tf2) !== bucket
    const c = done ? [...closes.slice(-19), last] : closes.slice(-20)
    if (c.length < 20) continue
    const m = c.reduce((a, b) => a + b, 0) / c.length
    out[i] = c[c.length - 1] > m ? 1 : -1
  }
  return out
}

function features(bars: Candle[], tf: number) {
  const cl = bars.map((b) => b.close)
  const R = rsiSeries(cl, 14), A = atrSeries(bars, 14), A100 = atrSeries(bars, 100), M50 = sma(cl, 50)
  const h1 = higherTrend(bars, tf, 3600), h4 = higherTrend(bars, tf, 14400)
  const n = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? NaN : v)
  return (i: number, s: number): Record<string, number> => {
    const t = bars[i].time + tf, b = bars[i]
    return {
      hour: ((t % 86400) / 3600),
      dow: (Math.floor(t / 86400) + 4) % 7,                                     // 0 = dimanche
      side: s,
      h4: n(h4[i]) * s,                                                          // +1 = dans le sens de la tendance H4
      h1: n(h1[i]) * s,
      vol: n(A[i]) / n(A100[i]),                                                 // volatilité récente / habituelle
      rsi: n(R[i]),
      ma50: (b.close - n(M50[i])) / n(A[i]) * s,                                 // > 0 = du côté du trade par rapport à la MM50
      candle: Math.sign(b.close - b.open) * s,                                   // bougie du signal dans le sens du trade
      move: i >= 24 ? ((b.close - bars[i - 24].close) / n(A[i])) * s : NaN,      // déjà parcouru sur 24 bougies, dans le sens du trade (ATR)
    }
  }
}

export interface Cond {
  key: string; title: string
  bins: { label: string; test: (f: Record<string, number>) => boolean; avoid?: Avoid }[]
}
/** action « éviter » proposée pour une case : tranche horaire (money management) ou suppresseur */
export type Avoid = { kind: 'hours'; deb: number; fin: number } | { kind: 'rsi'; a: number; b: number } | { kind: 'ma50'; against: boolean } | { kind: 'move'; x: number }

const DAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi']
export const CONDS: Cond[] = [
  { key: 'hour', title: 'Heure (UTC)', bins: [0, 4, 8, 12, 16, 20].map((h) => ({
      label: `${String(h).padStart(2, '0')}–${String(h + 4).padStart(2, '0')} h`, test: (f) => f.hour >= h && f.hour < h + 4,
      avoid: { kind: 'hours' as const, deb: ((h + 4) % 24) * 60, fin: h * 60 } })) },
  { key: 'dow', title: 'Jour', bins: [1, 2, 3, 4, 5, 6, 0].map((d) => ({ label: DAYS[d], test: (f) => f.dow === d })) },
  { key: 'side', title: 'Sens', bins: [{ label: 'achat', test: (f) => f.side > 0 }, { label: 'vente', test: (f) => f.side < 0 }] },
  { key: 'h4', title: 'Tendance H4 (clôture / MM20)', bins: [{ label: 'dans le sens', test: (f) => f.h4 > 0 }, { label: 'contre', test: (f) => f.h4 < 0 }] },
  { key: 'h1', title: 'Tendance H1 (clôture / MM20)', bins: [{ label: 'dans le sens', test: (f) => f.h1 > 0 }, { label: 'contre', test: (f) => f.h1 < 0 }] },
  { key: 'vol', title: 'Volatilité (ATR14 / ATR100)', bins: [
      { label: 'faible (< 0,8)', test: (f) => f.vol < 0.8 }, { label: 'normale', test: (f) => f.vol >= 0.8 && f.vol <= 1.2 }, { label: 'forte (> 1,2)', test: (f) => f.vol > 1.2 }] },
  { key: 'rsi', title: 'RSI 14', bins: [[0, 30], [30, 45], [45, 55], [55, 70], [70, 100]].map(([a, b]) => ({
      label: a === 0 ? '< 30' : b === 100 ? '> 70' : `${a}–${b}`, test: (f) => f.rsi >= a && (b === 100 ? f.rsi <= 100 : f.rsi < b),
      avoid: { kind: 'rsi' as const, a, b } })) },
  { key: 'ma50', title: 'Prix / MM50 (côté du trade)', bins: [
      { label: 'contre (achat sous / vente au-dessus)', test: (f) => f.ma50 < -0.5, avoid: { kind: 'ma50', against: true } },
      { label: 'près (± 0,5 ATR)', test: (f) => Math.abs(f.ma50) <= 0.5 },
      { label: 'avec (achat au-dessus / vente sous)', test: (f) => f.ma50 > 0.5, avoid: { kind: 'ma50', against: false } }] },
  { key: 'move', title: 'Mouvement déjà fait dans le sens du trade (24 bougies, ATR)', bins: [
      { label: 'contre (le prix allait dans l’autre sens)', test: (f) => f.move < 0 },
      { label: 'faible (0 – 1,5)', test: (f) => f.move >= 0 && f.move <= 1.5 },
      { label: 'moyen (1,5 – 3)', test: (f) => f.move > 1.5 && f.move <= 3, avoid: { kind: 'move', x: 1.5 } },
      { label: 'fort (> 3) : fin de mouvement ?', test: (f) => f.move > 3, avoid: { kind: 'move', x: 3 } }] },
  { key: 'candle', title: 'Bougie du signal', bins: [{ label: 'dans le sens du trade', test: (f) => f.candle > 0 }, { label: 'contre', test: (f) => f.candle < 0 }] },
  { key: 'prev', title: 'Décision précédente', bins: [{ label: 'gagnante', test: (f) => f.prev > 0 }, { label: 'perdante', test: (f) => f.prev < 0 }] },
]

export interface Cell {
  label: string; avoid?: Avoid
  n: number; win: number; winCi: number; mean: number; meanCi: number
  old: { n: number; mean: number }; rec: { n: number; mean: number }
  flag: 'mieux' | 'pire' | null      // écart net à l'ensemble, même sens sur les deux périodes ET significatif à 95 %
}
export interface Analysis {
  n: number; split: number           // nombre de décisions ; heure de coupure ancien / récent
  all: { win: number; mean: number; meanCi: number; old: number; rec: number }
  conds: { key: string; title: string; cells: Cell[] }[]
  tested: number                     // nombre de cases testées (faux positifs attendus ≈ 5 % × tested / 2 par sens)
  model: { auc: number; nullAuc: number; nullSd: number; nTest: number } | null
}

const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN)
const sd = (v: number[]) => { const m = mean(v); return v.length > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1)) : NaN }

export function analyze(ds: Decision[]): Analysis {
  const n = ds.length, cut = Math.floor(n * 0.7), split = n ? ds[Math.min(cut, n - 1)].time : 0
  const old = ds.slice(0, cut), rec = ds.slice(cut)
  const nets = ds.map((d) => d.net)
  const all = { win: ds.filter((d) => d.net > 0).length / Math.max(1, n), mean: mean(nets), meanCi: 1.96 * sd(nets) / Math.sqrt(Math.max(1, n)),
                old: mean(old.map((d) => d.net)), rec: mean(rec.map((d) => d.net)) }
  let tested = 0
  const conds = CONDS.map((c) => ({
    key: c.key, title: c.title,
    cells: c.bins.map((b): Cell => {
      const sel = ds.filter((d) => b.test(d.f)), v = sel.map((d) => d.net)
      const o = old.filter((d) => b.test(d.f)).map((d) => d.net), r = rec.filter((d) => b.test(d.f)).map((d) => d.net)
      const w = sel.filter((d) => d.net > 0).length / Math.max(1, sel.length)
      const m = mean(v), ci = 1.96 * sd(v) / Math.sqrt(Math.max(1, v.length))
      let flag: Cell['flag'] = null
      if (sel.length >= 20 && o.length >= 10 && r.length >= 5) {
        tested++
        const dOld = mean(o) - all.old, dRec = mean(r) - all.rec
        // l'écart à l'ensemble doit dépasser la marge d'erreur de la case ET garder le même sens sur les deux périodes
        if (Math.abs(m - all.mean) > ci && Math.sign(dOld) === Math.sign(dRec)) flag = dOld > 0 ? 'mieux' : 'pire'
      }
      return { label: b.label, avoid: b.avoid, n: sel.length, win: w, winCi: 1.96 * Math.sqrt(w * (1 - w) / Math.max(1, sel.length)),
               mean: m, meanCi: ci, old: { n: o.length, mean: mean(o) }, rec: { n: r.length, mean: mean(r) }, flag }
    }).filter((x) => x.n > 0),
  }))
  return { n, split, all, conds, tested, model: model(ds, cut) }
}

// ---- régression logistique (gagnant / perdant) : apprise sur l'ancien, notée sur le récent --------------------
function vec(f: Record<string, number>): number[] {
  const z = (x: number) => (Number.isFinite(x) ? x : 0)
  const a = (2 * Math.PI * f.hour) / 24
  return [Math.sin(a), Math.cos(a), z(f.side), z(f.h4), z(f.h1), Math.min(3, z(f.vol)) - 1, (z(f.rsi) - 50) / 20,
          Math.max(-5, Math.min(5, z(f.ma50))) / 2, z(f.candle), z(f.prev), f.dow === 1 ? 1 : 0, f.dow === 5 ? 1 : 0,
          Math.max(-6, Math.min(6, z(f.move))) / 3]
}
function fit(X: number[][], y: number[]): number[] {
  const k = X[0].length + 1, w = new Array(k).fill(0), lr = 0.1, l2 = 0.05
  for (let it = 0; it < 300; it++) {
    const g = new Array(k).fill(0)
    for (let i = 0; i < X.length; i++) {
      const p = 1 / (1 + Math.exp(-(w[0] + X[i].reduce((s, x, j) => s + x * w[j + 1], 0))))
      const e = p - y[i]; g[0] += e; X[i].forEach((x, j) => { g[j + 1] += e * x })
    }
    for (let j = 0; j < k; j++) w[j] -= lr * (g[j] / X.length + (j ? l2 * w[j] : 0))
  }
  return w
}
function auc(score: number[], y: number[]): number {
  const o = score.map((s, i) => [s, y[i]]).sort((a, b) => a[0] - b[0])
  let rank = 0, sumPos = 0, nPos = 0
  for (let i = 0; i < o.length; i++) { rank = i + 1; if (o[i][1] === 1) { sumPos += rank; nPos++ } }
  const nNeg = o.length - nPos
  return nPos && nNeg ? (sumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg) : NaN
}
function model(ds: Decision[], cut: number) {
  const tr = ds.slice(0, cut), te = ds.slice(cut)
  if (tr.length < 60 || te.length < 25) return null
  const Xtr = tr.map((d) => vec(d.f)), ytr: number[] = tr.map((d) => (d.net > 0 ? 1 : 0)), Xte = te.map((d) => vec(d.f)), yte = te.map((d) => (d.net > 0 ? 1 : 0))
  const score = (w: number[]) => Xte.map((x) => w[0] + x.reduce((s, v, j) => s + v * w[j + 1], 0))
  const a = auc(score(fit(Xtr, ytr)), yte)
  // hasard : même modèle appris sur des résultats mélangés (graine fixe : même résultat à chaque calcul)
  let seed = 12345
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const nulls: number[] = []
  for (let s = 0; s < 20; s++) {
    const y2 = [...ytr]
    for (let i = y2.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [y2[i], y2[j]] = [y2[j], y2[i]] }
    nulls.push(auc(score(fit(Xtr, y2)), yte))
  }
  return { auc: a, nullAuc: mean(nulls), nullSd: sd(nulls), nTest: te.length }
}

/** règle correspondant à « Éviter » : tranche horaire (money management) ou suppresseur de biais */
export function avoidRule(av: Avoid): { money: MoneyRule } | { suppressor: Suppressor } {
  if (av.kind === 'hours') { const r = newMoneyRule('hours'); r.params = { deb: av.deb, fin: av.fin }; return { money: r } }
  if (av.kind === 'rsi') {
    const s = newSuppressor('rsi'); s.params = { ...s.params, n: 14 }
    const c = av.a === 0 ? { op: 2, a: av.b, b: 0 } : av.b === 100 ? { op: 1, a: av.a, b: 0 } : { op: 3, a: av.a, b: av.b }
    s.noBuy = { ...c }; s.noSell = { ...c }
    return { suppressor: s }
  }
  if (av.kind === 'move') {
    const s = newSuppressor('move'); s.params = { n: 24, atr: 14, x: av.x }
    s.noBuy = { op: 1, a: av.x, b: 0 }; s.noSell = { op: 2, a: -av.x, b: 0 }
    return { suppressor: s }
  }
  const s = newSuppressor('sma'); s.params = { n: 50 }
  s.noBuy = { op: av.against ? 6 : 5, a: 0, b: 0 }; s.noSell = { op: av.against ? 5 : 6, a: 0, b: 0 }
  return { suppressor: s }
}

