// Indicateurs techniques ajoutables depuis la boîte à outils.
// Un indicateur = des paramètres + une fonction de calcul qui renvoie des courbes.
// « overlay » : tracé sur le graphique des prix ; « pane » : panneau séparé sous le graphique.

import type { Candle } from './api'

export interface IndicatorParam {
  key: string
  label: string
  default: number
  min: number
  max: number
  step?: number
}

export interface IndicatorLine {
  name: string
  color: string
  kind: 'line' | 'histogram'
  data: { time: number; value: number; color?: string }[]
}

export interface IndicatorOutput {
  lines: IndicatorLine[]
  levels?: number[]          // lignes horizontales de repère (ex. 30 / 70 du RSI)
}

export interface IndicatorDef {
  id: string
  name: string
  short: string
  description: string
  placement: 'overlay' | 'pane'
  params: IndicatorParam[]
  colors: string[]             // couleurs par défaut des courbes
  compute: (bars: Candle[], p: Record<string, number>, colors: string[]) => IndicatorOutput
}

export interface IndicatorInstance {
  uid: string
  id: string
  params: Record<string, number>
  colors: string[]
  visible: boolean
  tfs?: number[]          // unités de temps (secondes) où l'indicateur est affiché ; absent = toutes
}

/** Visible sur l'unité de temps `tf` ? (liste absente ou vide = toutes les UT) */
export function shownOnTf(tfs: number[] | undefined, tf: number): boolean {
  return !tfs || tfs.length === 0 || tfs.includes(tf)
}

// ---- briques de calcul ------------------------------------------------------
type Num = number | null

export function sma(v: number[], n: number): Num[] {
  const out: Num[] = []
  let s = 0
  v.forEach((x, i) => {
    s += x
    if (i >= n) s -= v[i - n]
    out.push(i >= n - 1 ? s / n : null)
  })
  return out
}

export function ema(v: Num[], n: number): Num[] {
  const k = 2 / (n + 1)
  const out: Num[] = []
  let prev: number | null = null
  let seed: number[] = []
  for (const x of v) {
    if (x == null) { out.push(null); continue }
    if (prev == null) {
      seed.push(x)
      if (seed.length === n) { prev = seed.reduce((a, b) => a + b, 0) / n; out.push(prev); seed = [] } else out.push(null)
      continue
    }
    prev = x * k + prev * (1 - k)
    out.push(prev)
  }
  return out
}

function wilder(v: number[], n: number): Num[] {
  const out: Num[] = []
  let prev: number | null = null
  v.forEach((x, i) => {
    if (i < n - 1) { out.push(null); return }
    if (prev == null) prev = v.slice(0, n).reduce((a, b) => a + b, 0) / n
    else prev = (prev * (n - 1) + x) / n
    out.push(prev)
  })
  return out
}

function stdev(v: number[], n: number): Num[] {
  return v.map((_, i) => {
    if (i < n - 1) return null
    const w = v.slice(i - n + 1, i + 1)
    const m = w.reduce((a, b) => a + b, 0) / n
    return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / n)
  })
}

function rolling(v: number[], n: number, f: (w: number[]) => number): Num[] {
  return v.map((_, i) => (i < n - 1 ? null : f(v.slice(i - n + 1, i + 1))))
}

function trueRange(b: Candle[]): number[] {
  return b.map((x, i) => (i === 0 ? x.high - x.low
    : Math.max(x.high - x.low, Math.abs(x.high - b[i - 1].close), Math.abs(x.low - b[i - 1].close))))
}

/** RSI de Wilder sur les clôtures (même calcul que l'indicateur RSI affiché). */
export function rsiSeries(cl: number[], n: number): Num[] {
  const up = cl.map((x, i) => (i === 0 ? 0 : Math.max(x - cl[i - 1], 0)))
  const dn = cl.map((x, i) => (i === 0 ? 0 : Math.max(cl[i - 1] - x, 0)))
  const g = wilder(up, n), l = wilder(dn, n)
  return g.map((v, i) => (v == null || l[i] == null ? null : l[i] === 0 ? 100 : 100 - 100 / (1 + v / l[i]!)))
}

/** Bandes de Bollinger : moyenne ± k écarts-types (même calcul que l'indicateur affiché). */
export function bollingerSeries(cl: number[], n: number, k: number): { up: Num[]; mid: Num[]; low: Num[] } {
  const m = sma(cl, n), s = stdev(cl, n)
  return {
    up: m.map((v, i) => (v == null || s[i] == null ? null : v + k * s[i]!)),
    mid: m,
    low: m.map((v, i) => (v == null || s[i] == null ? null : v - k * s[i]!)),
  }
}

/** ATR de Wilder (même calcul que l'indicateur ATR affiché). */
export function atrSeries(b: Candle[], n = 14): Num[] {
  return wilder(trueRange(b), n)
}

function line(name: string, color: string, bars: Candle[], vals: Num[]): IndicatorLine {
  return { name, color, kind: 'line', data: vals.flatMap((v, i) => (v == null || !Number.isFinite(v) ? [] : [{ time: bars[i].time, value: v }])) }
}

// ---- catalogue -----------------------------------------------------------------
export const INDICATORS: IndicatorDef[] = [
  {
    id: 'sma', name: 'Moyenne mobile simple', short: 'SMA', placement: 'overlay',
    description: 'Moyenne des N dernières clôtures.',
    params: [{ key: 'n', label: 'Période', default: 20, min: 1, max: 500 }],
    colors: ['#f7c948'],
    compute: (b, p, c) => ({ lines: [line(`SMA ${p.n}`, c[0], b, sma(b.map((x) => x.close), p.n))] }),
  },
  {
    id: 'ema', name: 'Moyenne mobile exponentielle', short: 'EMA', placement: 'overlay',
    description: 'Moyenne qui donne plus de poids aux bougies récentes.',
    params: [{ key: 'n', label: 'Période', default: 50, min: 1, max: 500 }],
    colors: ['#42a5f5'],
    compute: (b, p, c) => ({ lines: [line(`EMA ${p.n}`, c[0], b, ema(b.map((x) => x.close), p.n))] }),
  },
  {
    id: 'bb', name: 'Bandes de Bollinger', short: 'BB', placement: 'overlay',
    description: 'Moyenne ± k écarts-types : mesure si le prix est « étiré ».',
    params: [{ key: 'n', label: 'Période', default: 20, min: 2, max: 500 }, { key: 'k', label: 'Écarts-types', default: 2, min: 0.5, max: 5, step: 0.1 }],
    colors: ['#b39ddb', '#7e57c2', '#b39ddb'],
    compute: (b, p, c) => {
      const bb = bollingerSeries(b.map((x) => x.close), p.n, p.k)
      return { lines: [line('BB haute', c[0], b, bb.up), line(`BB ${p.n}`, c[1], b, bb.mid), line('BB basse', c[2], b, bb.low)] }
    },
  },
  {
    id: 'donchian', name: 'Canal de Donchian', short: 'DC', placement: 'overlay',
    description: 'Plus haut et plus bas des N dernières bougies (cassures de range).',
    params: [{ key: 'n', label: 'Période', default: 20, min: 2, max: 500 }],
    colors: ['#26a69a', '#ef5350'],
    compute: (b, p, c) => ({
      lines: [line('DC haut', c[0], b, rolling(b.map((x) => x.high), p.n, (w) => Math.max(...w))),
              line('DC bas', c[1], b, rolling(b.map((x) => x.low), p.n, (w) => Math.min(...w)))],
    }),
  },
  {
    id: 'rsi', name: 'RSI', short: 'RSI', placement: 'pane',
    description: 'Force relative (0–100) : au-dessus de 70 = suracheté, sous 30 = survendu.',
    params: [{ key: 'n', label: 'Période', default: 14, min: 2, max: 200 }, { key: 'hi', label: 'Niveau haut', default: 70, min: 0, max: 100 }, { key: 'lo', label: 'Niveau bas', default: 30, min: 0, max: 100 },
             { key: 'mid', label: 'Niveau milieu (0 = aucun)', default: 50, min: 0, max: 100 }],
    colors: ['#ab47bc'],
    compute: (b, p, c) => {
      return { lines: [line(`RSI ${p.n}`, c[0], b, rsiSeries(b.map((x) => x.close), p.n))], levels: [p.lo, ...(p.mid > 0 ? [p.mid] : []), p.hi] }
    },
  },
  {
    id: 'macd', name: 'MACD', short: 'MACD', placement: 'pane',
    description: 'Écart entre deux moyennes exponentielles, sa ligne de signal et l’histogramme.',
    params: [{ key: 'fast', label: 'Rapide', default: 12, min: 1, max: 200 }, { key: 'slow', label: 'Lente', default: 26, min: 2, max: 400 }, { key: 'signal', label: 'Signal', default: 9, min: 1, max: 100 }],
    colors: ['#2962ff', '#ff6d00'],
    compute: (b, p, c) => {
      const cl = b.map((x) => x.close), f = ema(cl, p.fast), s = ema(cl, p.slow)
      const m = f.map((v, i) => (v == null || s[i] == null ? null : v - s[i]!))
      const sig = ema(m, p.signal)
      const hist = m.map((v, i) => (v == null || sig[i] == null ? null : v - sig[i]!))
      const h = line('Histogramme', '#26a69a', b, hist)
      h.kind = 'histogram'
      h.data = h.data.map((d) => ({ ...d, color: d.value >= 0 ? '#26a69a88' : '#ef535088' }))
      return { lines: [h, line('MACD', c[0], b, m), line('Signal', c[1], b, sig)], levels: [0] }
    },
  },
  {
    id: 'stoch', name: 'Stochastique', short: 'Stoch', placement: 'pane',
    description: 'Position de la clôture dans le range des N dernières bougies (0–100).',
    params: [{ key: 'k', label: '%K', default: 14, min: 2, max: 200 }, { key: 'd', label: '%D', default: 3, min: 1, max: 50 }, { key: 'smooth', label: 'Lissage', default: 3, min: 1, max: 50 }],
    colors: ['#29b6f6', '#ffa726'],
    compute: (b, p, c) => {
      const hh = rolling(b.map((x) => x.high), p.k, (w) => Math.max(...w)), ll = rolling(b.map((x) => x.low), p.k, (w) => Math.min(...w))
      const raw = b.map((x, i) => (hh[i] == null || ll[i] == null || hh[i] === ll[i] ? null : (100 * (x.close - ll[i]!)) / (hh[i]! - ll[i]!)))
      const smoothSma = (v: Num[], n: number): Num[] => v.map((_, i) => {
        if (i < n - 1) return null
        const w = v.slice(i - n + 1, i + 1)
        return w.some((x) => x == null) ? null : (w as number[]).reduce((a, x) => a + x, 0) / n
      })
      const k = smoothSma(raw, p.smooth), d = smoothSma(k, p.d)
      return { lines: [line('%K', c[0], b, k), line('%D', c[1], b, d)], levels: [20, 80] }
    },
  },
  {
    id: 'volume', name: 'Volume (ticks)', short: 'Vol', placement: 'pane',
    description: 'Volume en ticks : nombre de changements de prix pendant la bougie (Deriv ne donne pas de volume réel). '
      + 'Mesure l’activité du marché. Connu seulement depuis le début de l’enregistrement des ticks.',
    params: [{ key: 'n', label: 'Moyenne (0 = aucune)', default: 20, min: 0, max: 500 }],
    colors: ['#ffb74d'],
    compute: (b, p, c) => {
      const known = b.map((x) => (x.volume == null ? null : x.volume))
      const h = line('Volume', '#26a69a', b, known)
      h.kind = 'histogram'
      const dir = new Map(b.map((x) => [x.time, x.close >= x.open]))
      h.data = h.data.map((d) => ({ ...d, color: dir.get(d.time) ? '#26a69a88' : '#ef535088' }))
      const lines = [h]
      if (p.n > 0) {
        // moyenne seulement sur des fenêtres entièrement connues
        const m = known.map((_, i) => {
          if (i < p.n - 1) return null
          const w = known.slice(i - p.n + 1, i + 1)
          return w.some((x) => x == null) ? null : (w as number[]).reduce((a, x) => a + x, 0) / p.n
        })
        lines.push(line(`Moyenne ${p.n}`, c[0], b, m))
      }
      return { lines }
    },
  },
  {
    id: 'atr', name: 'ATR', short: 'ATR', placement: 'pane',
    description: 'Amplitude moyenne des bougies : mesure de la volatilité (utile pour placer les stops).',
    params: [{ key: 'n', label: 'Période', default: 14, min: 1, max: 200 }],
    colors: ['#ef9a9a'],
    compute: (b, p, c) => ({ lines: [line(`ATR ${p.n}`, c[0], b, wilder(trueRange(b), p.n))] }),
  },
  {
    id: 'cci', name: 'CCI', short: 'CCI', placement: 'pane',
    description: 'Écart du prix typique à sa moyenne, en multiples de l’écart moyen (±100).',
    params: [{ key: 'n', label: 'Période', default: 20, min: 2, max: 200 }],
    colors: ['#80cbc4'],
    compute: (b, p, c) => {
      const tp = b.map((x) => (x.high + x.low + x.close) / 3), m = sma(tp, p.n)
      const md = tp.map((_, i) => (i < p.n - 1 ? null : tp.slice(i - p.n + 1, i + 1).reduce((a, x) => a + Math.abs(x - m[i]!), 0) / p.n))
      return { lines: [line(`CCI ${p.n}`, c[0], b, tp.map((x, i) => (m[i] == null || !md[i] ? null : (x - m[i]!) / (0.015 * md[i]!))))], levels: [-100, 100] }
    },
  },
  {
    id: 'roc', name: 'Taux de variation (ROC)', short: 'ROC', placement: 'pane',
    description: 'Variation en % sur N bougies (momentum).',
    params: [{ key: 'n', label: 'Période', default: 10, min: 1, max: 500 }],
    colors: ['#fff176'],
    compute: (b, p, c) => ({ lines: [line(`ROC ${p.n}`, c[0], b, b.map((x, i) => (i < p.n ? null : (100 * (x.close - b[i - p.n].close)) / b[i - p.n].close)))], levels: [0] }),
  },
]

export const indicatorDef = (id: string) => INDICATORS.find((d) => d.id === id)

export function newIndicator(id: string): IndicatorInstance {
  const d = indicatorDef(id)!
  return { uid: `${id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, id,
           params: Object.fromEntries(d.params.map((p) => [p.key, p.default])), colors: [...d.colors], visible: true }
}

export function indicatorLabel(i: IndicatorInstance): string {
  const d = indicatorDef(i.id)
  return d ? `${d.short} (${d.params.map((p) => i.params[p.key]).join(', ')})` : i.id
}
