// Indicateurs techniques ajoutables depuis la boîte à outils.
// Un indicateur = des paramètres + une fonction de calcul qui renvoie des courbes.
// « overlay » : tracé sur le graphique des prix ; « pane » : panneau séparé sous le graphique.

import type { Candle } from './api'
import { detectFigures, figureParams } from './figures'
import { aiResult } from './aiClient'
import { AI_DEFAULTS, MODEL_HELP, MODEL_NAMES } from './ai'
import { moveCone, regime, touchProb } from './forecastIndicators'

export interface IndicatorParam {
  key: string
  label: string
  default: number
  min: number
  max: number
  step?: number
  options?: string[]          // liste de choix (la valeur est l'indice) : affichée en menu déroulant
}

export interface IndicatorLine {
  name: string
  color: string
  kind: 'line' | 'histogram'
  data: { time: number; value: number; color?: string }[]
  hideLabel?: boolean          // pas d'étiquette de dernière valeur sur l'axe (ex. ligne de tendance cassée)
  dashed?: boolean             // trait pointillé (ex. ligne de cou, objectif)
  width?: number               // épaisseur (1 par défaut)
}

export interface IndicatorOutput {
  lines: IndicatorLine[]
  levels?: number[]          // lignes horizontales de repère (ex. 30 / 70 du RSI)
  precision?: number         // décimales affichées (sinon déduites des valeurs)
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

// ---- lignes de tendance automatiques ---------------------------------------------
export interface Trendline {
  side: 'res' | 'sup'           // res = ligne baissière (sommets descendants) ; sup = haussière (creux montants)
  a: number; b: number          // indices des deux pivots d'ancrage
  pa: number; slope: number     // prix au pivot a, pente par bougie
  confirmed: number             // indice où la ligne est connue (pivot b + k bougies)
  end: number                   // dernière bougie tracée (cassure, ou dernière bougie)
  broken: boolean
  touches: number
}

/**
 * Lignes de tendance tracées comme à la main : une ligne baissière relie deux sommets (pivots) descendants,
 * une ligne haussière deux creux montants. Valide si aucune clôture ne la franchit entre ses deux points
 * d'ancrage. Elle n'existe qu'une fois le 2e pivot confirmé (k bougies plus tard) ; si le prix l'a déjà
 * franchie à ce moment-là, elle n'aurait jamais été tracée en direct : on l'écarte. Cassure = 1re clôture
 * au-delà de la ligne ensuite. On garde les `n` lignes les plus récentes de chaque côté, sans doublon.
 */
export function trendlines(b: Candle[], p: { k: number; n: number; span: number; touches: number; tol: number }): Trendline[] {
  const k = Math.max(1, Math.round(p.k)), A = wilder(trueRange(b), 14)
  const piv: { i: number; hi: boolean }[] = []
  for (let i = k; i < b.length - k; i++) {
    let hi = true, lo = true
    for (let j = i - k; j <= i + k && (hi || lo); j++) {
      if (j === i) continue
      if (j < i ? b[j].high >= b[i].high : b[j].high > b[i].high) hi = false
      if (j < i ? b[j].low <= b[i].low : b[j].low < b[i].low) lo = false
    }
    if (hi) piv.push({ i, hi: true })
    if (lo) piv.push({ i, hi: false })
  }
  const last = b.length - 1, out: Trendline[] = []
  for (const side of ['res', 'sup'] as const) {
    const res = side === 'res'
    const pts = piv.filter((x) => x.hi === res).map((x) => x.i)
    const px = (i: number) => (res ? b[i].high : b[i].low)
    const chosen: Trendline[] = []
    for (let m = pts.length - 1; m >= 1 && chosen.length < p.n; m--) {
      const bi = pts[m]
      // ancrage le plus ancien possible (ligne la plus longue) parmi les pivots plus hauts (res) / plus bas (sup)
      for (let q = 0; q < m; q++) {
        const ai = pts[q]
        if (bi - ai < 2 * k || bi - ai > p.span) continue
        if (res ? px(bi) >= px(ai) : px(bi) <= px(ai)) continue
        const slope = (px(bi) - px(ai)) / (bi - ai), at = (i: number) => px(ai) + slope * (i - ai)
        let ok = true
        for (let i = ai + 1; i < bi && ok; i++) if (res ? b[i].close > at(i) : b[i].close < at(i)) ok = false
        if (!ok) continue
        const confirmed = bi + k
        if (confirmed > last) break                                          // 2e pivot pas encore confirmé
        let end = last, broken = false
        for (let i = bi + 1; i <= last; i++) {
          if (res ? b[i].close > at(i) : b[i].close < at(i)) { end = i; broken = true; break }
        }
        if (broken && end <= confirmed) continue                             // franchie avant d'être connue
        let touches = 0
        for (let i = ai; i <= end; i++) {
          const a = A[i] ?? 0
          if (Math.abs(px(i) - at(i)) <= p.tol * a) { touches++; i += k }    // une touche par groupe de bougies
        }
        if (touches < p.touches) continue
        const al = A[last] ?? 0
        const cand: Trendline = { side, a: ai, b: bi, pa: px(ai), slope, confirmed, end, broken, touches }
        // doublons : même point d'ancrage, ou quasi la même droite → on garde celle qui a le plus de touches
        const twin = chosen.findIndex((c) => c.a === ai || c.b === bi || c.a === bi || c.b === ai
          || (Math.abs((c.pa + c.slope * (last - c.a)) - at(last)) < 0.3 * al && Math.abs(c.slope - slope) * 20 < 0.5 * al))
        if (twin < 0) chosen.push(cand)
        else if (touches > chosen[twin].touches) chosen[twin] = cand
        break
      }
    }
    out.push(...chosen)
  }
  return out
}

function line(name: string, color: string, bars: Candle[], vals: Num[]): IndicatorLine {
  return { name, color, kind: 'line', data: vals.flatMap((v, i) => (v == null || !Number.isFinite(v) ? [] : [{ time: bars[i].time, value: v }])) }
}

// ---- IA (réseau de neurones, voir ai.ts) ------------------------------------------
/** Réglages communs à l'indicateur et à l'outil de signaux IA (mêmes réglages = même calcul, partagé). */
export function aiParamDefs(): IndicatorParam[] {
  const d = AI_DEFAULTS
  return [
    { key: 'source', label: 'Calcul', default: d.source, min: 0, max: 1, step: 1,
      options: ['Serveur (moteur) : instantané, calculé en continu, partagé', 'Navigateur : calculé sur cet appareil à chaque ouverture'] },
    { key: 'h', label: 'Horizon : direction dans N bougies', default: d.h, min: 1, max: 100, step: 1 },
    { key: 'n', label: 'Bougies en entrée', default: d.n, min: 3, max: 30, step: 1 },
    { key: 'model', label: 'Type de réseau', default: d.model, min: 0, max: MODEL_NAMES.length - 1, step: 1,
      options: MODEL_NAMES.map((n, k) => `${n} — ${MODEL_HELP[k]}`) },
    { key: 'ens', label: 'Réseaux moyennés', default: d.ens, min: 1, max: 9, step: 1 },
    { key: 'train', label: 'Exemples avant la 1re prédiction (navigateur)', default: d.train, min: 100, max: 5000, step: 50 },
    { key: 'retrain', label: 'Réapprendre toutes les N bougies', default: d.retrain, min: 5, max: 1000, step: 5 },
    { key: 'hist', label: 'Historique d\'apprentissage en plus (navigateur ; bougies, 0 = affichées seulement)', default: d.hist, min: 0, max: 100000, step: 1000 },
    { key: 'mem', label: 'Mémoire : exemples max (0 = tous)', default: d.mem, min: 0, max: 100000, step: 1000 },
    { key: 'epochs', label: 'Passes d\'apprentissage', default: d.epochs, min: 1, max: 200, step: 1 },
    { key: 'seuil', label: 'Seuil « confiant » (%)', default: d.seuil, min: 50, max: 95, step: 1 },
    { key: 'balance', label: 'Neutraliser la tendance de fond (1 = oui)', default: d.balance, min: 0, max: 1, step: 1 },
    { key: 'extra', label: 'Entrées en plus : MACD, Bollinger, jour (1 = oui ; sans gain mesuré)', default: d.extra, min: 0, max: 1, step: 1 },
  ]
}
export const aiParamsOf = (p: Record<string, number>) => Object.fromEntries(aiParamDefs().map((x) => [x.key, p[x.key] ?? x.default]))
/** Nom court du réseau choisi (ex. « LSTM ») */
export const aiModelName = (p: Record<string, number>) => MODEL_NAMES[Math.max(0, Math.min(MODEL_NAMES.length - 1, Math.round(p.model ?? AI_DEFAULTS.model)))]

const pct = (v: number) => `${(100 * v).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} %`
const fr = (v: number) => v.toLocaleString('fr-FR')

/** Réglages des indicateurs IA calculés uniquement par le moteur (sans les options du calcul navigateur). */
export function aiServerParamDefs(): IndicatorParam[] {
  return aiParamDefs().filter((x) => !['source', 'train', 'hist'].includes(x.key))
    .map((x) => (x.key === 'mem' ? { ...x, min: 500, max: 50000 } : x))
}

/** Indicateur « direction » (probabilité de hausse dans h bougies) : IA et IA multi-UT. */
function aiDirection(b: Candle[], q: Record<string, number>, c: string[], label: string): IndicatorOutput {
  const closed = b.slice(0, -1)
  const r = aiResult(closed, q)
  const ln: IndicatorLine = { name: '', color: c[0], kind: 'line', width: 2, hideLabel: false, data: [] }
  const lines = [ln]
  const name = `IA ${aiModelName(q)}${label}${q.source < 1 && !label ? ' serveur' : ''}`
  if (r?.status) ln.name = `${name} : ${r.status}`
  else if (!r) ln.name = `${name} : apprentissage…`
  if (r) {
    const s = r.stats
    const nUp = Math.round(s.upRate * s.known), nDn = s.known - nUp
    if (!r.status || s.known) ln.name = s.known ? `${name} ↑${q.h} · justesse ${pct(s.hits / s.known)} (${fr(s.known)})`
      + (nUp && nDn ? ` · hausses vues ${pct(s.upHits / nUp)} · baisses vues ${pct(s.dnHits / nDn)}` : '')
      + (s.confKnown ? ` · confiant ${pct(s.confHits / s.confKnown)} (${fr(s.confKnown)})` : ' · jamais confiant') : `${name} ↑${q.h}`
    ln.data = r.prob.flatMap((v, i) => (v == null || i >= closed.length ? [] : [{
      time: closed[i].time, value: 100 * v,
      color: 100 * v >= q.seuil ? '#26a69a' : 100 * v <= 100 - q.seuil ? '#ef5350' : c[0],
    }]))
    // repère invisible : garde la zone seuil bas – seuil haut toujours visible dans le panneau
    if (closed.length > 1) lines.push({ name: '', color: '#00000000', kind: 'line', hideLabel: true, data: [
      { time: closed[0].time, value: 95 - q.seuil }, { time: closed[closed.length - 1].time, value: q.seuil + 5 }] })
  }
  if (lines.length < 2) lines.push({ name: '', color: '#00000000', kind: 'line', hideLabel: true, data: [] })
  return { lines, levels: [100 - q.seuil, 50, q.seuil], precision: 1 }
}

/** Indicateur « fourchette de prix » : quantiles 10 / 25 / 50 / 75 / 90 % du prix dans h bougies, tracés à la bougie
 *  visée (h bougies plus loin ; au-delà de la dernière bougie, à intervalles réguliers de l'UT). */
function aiRange(b: Candle[], q: Record<string, number>, c: string[], label = ''): IndicatorOutput {
  const closed = b.slice(0, -1)
  const r = aiResult(closed, q)
  const mk = (name: string, color: string, k: number, width = 1, dashed = false): IndicatorLine =>
    ({ name, color, kind: 'line', width, dashed, hideLabel: k !== 2, data: [] })
  // ordre : la médiane d'abord (étiquette et légende), puis 25 / 75 %, puis 10 / 90 %
  const med = mk('', c[0], 2, 2, true)
  const q25 = mk('25 %', c[1], 1), q75 = mk('75 %', c[1], 3), q10 = mk('10 %', c[2], 0), q90 = mk('90 %', c[2], 4)
  const lines = [med, q25, q75, q10, q90], byK = [q10, q25, med, q75, q90]
  const name = `IA fourchette${label} ${aiModelName(q)} ↑${q.h}`
  if (!r) { med.name = `${name} : apprentissage…`; return { lines } }
  if (r.status) med.name = `${name} : ${r.status}`
  const h = q.h, qs = r.quant ?? []
  const steps = closed.slice(-6).map((x, i, a) => (i ? x.time - a[i - 1].time : Infinity))
  const tf = Math.min(...steps) || 60
  const lastT = closed.length ? closed[closed.length - 1].time : 0
  // score : le prix réel (clôture h bougies plus tard) était-il dans les zones ?
  let n = 0, in80 = 0, in50 = 0, sens = 0, nSens = 0
  for (let i = 0; i < closed.length; i++) {
    const v = qs[i]
    if (!v) continue
    const j = i + h
    const at = j < closed.length ? closed[j].time : lastT + (j - closed.length + 1) * tf
    v.forEach((x, k) => byK[k].data.push({ time: at, value: x }))
    if (j >= closed.length) continue
    const f = closed[j].close
    n++; if (f >= v[0] && f <= v[4]) in80++; if (f >= v[1] && f <= v[3]) in50++
    const p = r.prob[i]
    if (p != null && f !== closed[i].close) { nSens++; if ((p > 0.5) === (f > closed[i].close)) sens++ }
  }
  // la même bougie visée peut l'être deux fois au-delà d'un week-end : on garde la dernière prévision
  for (const l of lines) { const m = new Map(l.data.map((d) => [d.time, d])); l.data = [...m.values()].sort((x, y) => x.time - y.time) }
  const lastV = qs[closed.length - 1], lastP = r.prob[closed.length - 1]
  const digits = Math.max(2, String(closed[closed.length - 1]?.close ?? '').split('.')[1]?.length ?? 2)
  const px = (v: number) => v.toFixed(digits)
  if (!r.status || n) {
    med.name = name + (n ? ` · dans la zone 80 % : ${pct(in80 / n)} · dans la zone 50 % : ${pct(in50 / n)} (${fr(n)})` : '')
      + (nSens ? ` · sens ${pct(sens / nSens)}` : '')
      + (lastV && lastP != null ? ` · maintenant : hausse ${pct(lastP)} / baisse ${pct(1 - lastP)}, 80 % entre ${px(lastV[0])} et ${px(lastV[4])}, médiane ${px(lastV[2])}` : '')
  }
  return { lines }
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
    id: 'trendlines', name: 'Lignes de tendance (auto)', short: 'Trendlines', placement: 'overlay',
    description: 'Trace automatiquement les lignes de tendance : baissières (sommets descendants, rouge) et haussières '
      + '(creux montants, vert). Une ligne n’apparaît qu’une fois son 2e point confirmé ; cassée (clôture au-delà), elle '
      + 's’arrête et devient pâle.',
    params: [
      { key: 'k', label: 'Sommets / creux : bougies de chaque côté', default: 5, min: 2, max: 30 },
      { key: 'n', label: 'Lignes par côté', default: 3, min: 1, max: 5 },
      { key: 'span', label: 'Écart max entre les 2 points (bougies)', default: 150, min: 10, max: 1000 },
      { key: 'touches', label: 'Touches minimum (2 = les 2 points)', default: 2, min: 2, max: 6 },
      { key: 'tol', label: 'Tolérance d’une touche (× ATR)', default: 0.2, min: 0.05, max: 1, step: 0.05 },
      { key: 'broken', label: 'Garder les lignes cassées (1 = oui)', default: 1, min: 0, max: 1 },
    ],
    colors: ['#ef5350', '#26a69a'],
    compute: (b, p, c) => {
      const all = trendlines(b, { k: p.k, n: p.n, span: p.span, touches: p.touches, tol: p.tol })
      const lines: IndicatorLine[] = []
      // nombre de courbes fixe (n par côté) : le graphique crée ses séries une fois pour toutes
      for (const side of ['res', 'sup'] as const) {
        const list = all.filter((x) => x.side === side && (p.broken || !x.broken))
        for (let s = 0; s < Math.max(1, Math.min(5, Math.round(p.n))); s++) {
          const x = list[s], base = side === 'res' ? c[0] : c[1]
          if (!x) { lines.push({ name: '', color: base, kind: 'line', data: [], hideLabel: true }); continue }
          const col = x.broken ? `${base.slice(0, 7)}88` : base
          const at = (i: number) => x.pa + x.slope * (i - x.a)
          lines.push({
            name: `${side === 'res' ? 'Baissière' : 'Haussière'}${x.touches > 2 ? ` (${x.touches} touches)` : ''}`,
            color: col, kind: 'line', hideLabel: x.broken,
            data: [{ time: b[x.a].time, value: at(x.a), color: col }, { time: b[x.end].time, value: at(x.end), color: col }],
          })
        }
      }
      return { lines }
    },
  },
  {
    id: 'figures', name: 'Figures chartistes (tracé)', short: 'Figures', placement: 'overlay',
    description: 'Dessine les figures de l’outil de signaux « Figures » : double sommet / creux, épaule-tête-épaule (et '
      + 'inversée), biseaux, diamants, triangles, rectangles, drapeaux / fanions, tasse avec anse. Trait plein : contour '
      + '(sommets, bord haut, mât) ; pointillés : ligne de cou / bord bas ; violet : objectif (hauteur reportée). Une figure '
      + 'n’apparaît qu’une fois confirmée par la clôture de cassure. Bleu = cassure haussière, orange = baissière.',
    params: [
      ...figureParams(),
      { key: 'target', label: 'Objectif : longueur du trait (bougies, 0 = masqué)', default: 10, min: 0, max: 100 },
    ],
    colors: ['#42a5f5', '#ffa726', '#ab47bc'],
    compute: (b, p, c) => {
      // Une série ne peut porter qu'une valeur par instant : les figures sont réparties sur SLOTS « pistes » qui ne se
      // chevauchent pas dans le temps ; dans une piste, le segment qui relie deux figures est rendu transparent.
      const SLOTS = 6, HIDE = '#00000000'
      const figs = detectFigures(b, p)
      const tl = Math.max(0, Math.round(p.target))
      const end: number[] = Array(SLOTS).fill(-1)
      const tracks: { shape: IndicatorLine['data']; line: IndicatorLine['data']; target: IndicatorLine['data'] }[] =
        Array.from({ length: SLOTS }, () => ({ shape: [], line: [], target: [] }))
      const add = (arr: IndicatorLine['data'], pts: { i: number; price: number }[], col: string) => {
        const ok = pts.filter((q, n) => q.i >= 0 && q.i < b.length && (n === 0 || q.i > pts[n - 1].i))
        if (ok.length < 2) return
        ok.forEach((q, n) => arr.push({ time: b[q.i].time, value: q.price, color: n === ok.length - 1 ? HIDE : col }))
      }
      for (const f of figs) {
        const last = Math.min(b.length - 1, f.j + tl)
        const s = end.findIndex((e) => e < f.start)
        if (s < 0) continue                                    // trop de figures superposées : ignorée
        end[s] = Math.max(last, f.j)
        const col = f.side === 'up' ? c[0] : c[1]
        add(tracks[s].shape, f.shape, col)
        add(tracks[s].line, f.line, col)
        if (tl > 0) add(tracks[s].target, [{ i: f.j, price: f.target }, { i: last, price: f.target }], c[2])
      }
      const lines: IndicatorLine[] = []
      tracks.forEach((t) => {
        lines.push({ name: '', color: c[0], kind: 'line', data: t.shape, hideLabel: true, width: 2 })
        lines.push({ name: '', color: c[0], kind: 'line', data: t.line, hideLabel: true, dashed: true })
        lines.push({ name: '', color: c[2], kind: 'line', data: t.target, hideLabel: true, dashed: true })
      })
      return { lines }
    },
  },
  {
    id: 'ia', name: 'IA : direction du marché (réseau de neurones)', short: 'IA', placement: 'pane',
    description: 'Probabilité (0–100 %) que le prix soit plus haut dans N bougies, donnée par un réseau de neurones (au choix : '
      + 'logistique, dense à 1 / 2 / 3 couches, convolutif CNN 1D ou récurrent LSTM) appris '
      + 'sur l’historique chargé de cette paire et de cette unité de temps, sans jamais voir le futur (réappris régulièrement). '
      + 'Vert au-dessus du seuil, rouge en dessous de 100 − seuil. La « justesse » de la légende est mesurée sur des '
      + 'prédictions faites avant de connaître le résultat : 50 % = pas mieux qu’une pièce ; « hausses vues » / « baisses vues » : '
      + 'part des hausses (baisses) réelles que l’outil avait annoncées. Le réseau apprend aussi sur un long historique de la base '
      + '(20 000 bougies par défaut). Par défaut, le calcul est fait par le moteur sur le serveur (affichage instantané, '
      + 'calcul en continu) ; il peut aussi être fait dans le navigateur. Par défaut, la tendance de fond est neutralisée : '
      + 'hausses et baisses pèsent autant à l’apprentissage, l’outil ne se contente pas de répéter la tendance. Aide à l’analyse, pas une certitude.',
    params: aiParamDefs(),
    colors: ['#b388ff'],
    compute: (b, p, c) => aiDirection(b, aiParamsOf(p), c, ''),
  },
  {
    id: 'ia_mtf', name: 'IA multi-UT : direction du marché (avec les unités de temps supérieures)', short: 'IA multi-UT', placement: 'pane',
    description: 'Comme « IA : direction du marché », mais le réseau voit aussi les unités de temps supérieures (les 3 suivantes : '
      + 'pour M15, H1 / H4 / D1 ; pour H1, H4 / D1) : pour chacune, sa dernière bougie CLÔTURÉE (mouvement sur 1, 3 et 10 bougies, '
      + 'position par rapport aux moyennes 20 et 50, RSI) et la position du prix actuel par rapport à elle. Aucune donnée future : '
      + 'une bougie H4 n’est utilisée qu’une fois clôturée. Calcul par le moteur (serveur) uniquement. '
      + 'Même lecture que l’indicateur IA : probabilité de hausse dans N bougies, justesse mesurée sans voir le futur.',
    params: aiServerParamDefs(),
    colors: ['#4dd0e1'],
    compute: (b, p, c) => aiDirection(b, { ...aiParamsOf(p), source: 0, mtf: 1 }, c, ' multi-UT'),
  },
  {
    id: 'ia_range', name: 'IA : fourchette de prix (où sera le prix dans N bougies)', short: 'IA fourchette', placement: 'overlay',
    description: 'Le réseau prédit, à chaque bougie, la répartition du prix N bougies plus tard : la médiane (trait pointillé), '
      + 'une zone où le prix a 50 % de chances de finir (traits pleins) et une zone à 80 % (traits fins). Les zones sont tracées '
      + 'à l’endroit qu’elles visent (N bougies plus loin) : sur l’historique, on voit si le prix est bien resté dedans ; à droite, '
      + 'la fourchette pour les N prochaines bougies. Le score « dans la zone 80 % » doit être proche de 80 % (sinon les zones sont '
      + 'trop étroites ou trop larges) ; la probabilité de hausse / baisse est déduite de la fourchette. Apprentissage sans voir le futur, '
      + 'calcul par le moteur (serveur). Sur le forex, la LARGEUR (l’amplitude attendue) est en général plus fiable que le sens.',
    params: aiServerParamDefs().filter((x) => x.key !== 'balance' && x.key !== 'seuil')
      .map((x) => (x.key === 'h' ? { ...x, label: 'Horizon : prix dans N bougies' } : x)),
    colors: ['#ffb74d', '#ffb74d', '#ffe0b2'],
    compute: (b, p, c) => aiRange(b, { ...aiParamsOf(p), source: 0, task: 1 }, c),
  },
  {
    id: 'ia_range_mtf', name: 'IA multi-UT : fourchette de prix (avec les unités de temps supérieures)', short: 'IA fourchette multi-UT', placement: 'overlay',
    description: 'Comme « IA : fourchette de prix » (médiane, zones 50 % et 80 % du prix dans N bougies, score de couverture, '
      + 'probabilité de hausse / baisse), mais le réseau voit aussi les unités de temps supérieures (les 3 suivantes : pour M15, '
      + 'H1 / H4 / D1 ; pour H1, H4 / D1), uniquement leurs bougies CLÔTURÉES, comme « IA multi-UT : direction ». '
      + 'Calcul par le moteur (serveur).',
    params: aiServerParamDefs().filter((x) => x.key !== 'balance' && x.key !== 'seuil')
      .map((x) => (x.key === 'h' ? { ...x, label: 'Horizon : prix dans N bougies' } : x)),
    colors: ['#4dd0e1', '#4dd0e1', '#b2ebf2'],
    compute: (b, p, c) => aiRange(b, { ...aiParamsOf(p), source: 0, task: 1, mtf: 1 }, c, ' multi-UT'),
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
  {
    id: 'move', name: 'Mouvement déjà fait (en ATR)', short: 'Mvt',
    placement: 'pane',
    description: 'Chemin parcouru par le prix sur les N dernières bougies, en multiples de l’ATR : clôture − clôture d’il y a N bougies, '
      + 'divisé par l’ATR. +2 = le prix a déjà monté de 2 ATR ; −2 = il a déjà baissé de 2 ATR. Sert à repérer une entrée « en fin de mouvement ».',
    params: [{ key: 'n', label: 'Nombre de bougies', default: 24, min: 1, max: 500 }, { key: 'atr', label: 'ATR : période', default: 14, min: 1, max: 200 },
             { key: 'x', label: 'Repère (± ATR)', default: 2, min: 0, max: 50, step: 0.1 }],
    colors: ['#4dd0e1'],
    compute: (b, p, c) => {
      const A = wilder(trueRange(b), p.atr)
      return { lines: [line(`Mvt ${p.n}`, c[0], b, b.map((x, i) => (i < p.n || A[i] == null || !A[i] ? null : (x.close - b[i - p.n].close) / A[i]!)))],
               levels: [-p.x, 0, p.x], precision: 2 }
    },
  },
  {
    id: 'touch', name: 'Probabilité de toucher (référence hasard d’un trade)', short: 'P(toucher)', placement: 'pane',
    description: 'Pour un achat à la clôture avec cet objectif et ce stop (pips) : probabilité que le prix touche l’objectif avant le stop '
      + '(courbe épaisse) ou le stop avant l’objectif, dans les N prochaines bougies, SI le marché est au hasard avec la volatilité '
      + 'actuelle. Les lignes de repère : la part de trades gagnants que donne le hasard (stop ÷ (objectif + stop)), et celle qu’il '
      + 'faut, frais compris. Un outil de signaux ne vaut quelque chose que s’il fait mieux que ces chiffres. Le score compare '
      + 'l’annoncé à ce qui est réellement arrivé sur l’historique chargé. Sert aussi à choisir objectif / stop / durée réalistes.',
    params: [{ key: 'tp', label: 'Objectif (pips, 0 = aucun)', default: 20, min: 0, max: 100000, step: 1 },
             { key: 'sl', label: 'Stop (pips, 0 = aucun)', default: 20, min: 0, max: 100000, step: 1 },
             { key: 'n', label: 'Horizon (bougies)', default: 24, min: 1, max: 2000 },
             { key: 'vol', label: 'Volatilité mesurée sur (bougies)', default: 100, min: 10, max: 2000 },
             { key: 'cost', label: 'Frais par trade (pips)', default: 2.6, min: 0, max: 1000, step: 0.1 }],
    colors: ['#26a69a', '#ef5350'],
    compute: (b, p, c) => touchProb(b, p, c),
  },
  {
    id: 'cone', name: 'Cône de mouvement attendu (amplitude des N prochaines bougies)', short: 'Cône', placement: 'overlay',
    description: 'Prévoit la TAILLE du prochain mouvement, pas son sens : zone où le prix devrait finir dans N bougies avec 68 % '
      + '(traits pleins) et 95 % (pointillés) de chances. Volatilité récente sur 3 horizons (12, 48, 240 bougies) et profil horaire '
      + '(l’ouverture de Londres ou de New York bouge plus que la nuit), appris sans voir le futur. Sur l’historique, la zone est '
      + 'tracée à l’heure qu’elle visait (on voit si le prix y est resté) ; à droite, le cône qui part de la dernière bougie. '
      + 'Calage : la largeur est corrigée d’après les écarts réellement observés jusque-là (les marchés ont plus de gros écarts '
      + 'qu’une courbe en cloche). Le score « dans la zone 68 % » doit être proche de 68 %. Sert à placer objectif et stop, et à ne pas trader quand le '
      + 'mouvement attendu est à peine plus grand que les frais.',
    params: [{ key: 'n', label: 'Horizon (bougies)', default: 12, min: 1, max: 500 },
             { key: 'profile', label: 'Profil horaire (1 = oui)', default: 1, min: 0, max: 1, step: 1 },
             { key: 'calib', label: 'Calage sur les écarts réels passés (1 = oui)', default: 1, min: 0, max: 1, step: 1 },
             { key: 'cost', label: 'Frais par trade (pips)', default: 2.6, min: 0, max: 1000, step: 0.1 }],
    colors: ['#90caf9', '#5c6bc0'],
    compute: (b, p, c) => moveCone(b, p, c),
  },
  {
    id: 'regime', name: 'Régime du marché : tendance, oscillation ou hasard', short: 'Régime', placement: 'pane',
    description: 'Ratio de variance : le mouvement sur q bougies comparé à q fois le mouvement d’une bougie, sur les W dernières '
      + 'bougies. 1 = hasard ; au-dessus de la bande (vert) = les mouvements se prolongent (tendance) ; au-dessous (rouge) = ils '
      + 'se défont (retour à la moyenne). La bande = ce que le hasard seul peut donner. Le titre indique si le régime d’un bloc '
      + 'de W bougies annonce celui du bloc suivant (corrélation) : s’il ne se prolonge pas, il ne sert pas à choisir sa stratégie.',
    params: [{ key: 'q', label: 'Mouvement mesuré sur q bougies', default: 8, min: 2, max: 200 },
             { key: 'w', label: 'Fenêtre W (bougies)', default: 240, min: 20, max: 5000 }],
    colors: ['#b0bec5', '#66bb6a', '#ef5350'],
    compute: (b, p, c) => regime(b, p, c),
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
  if (d?.id === 'ia_mtf' || d?.id === 'ia_range' || d?.id === 'ia_range_mtf') { const q = aiParamsOf(i.params); return `${d.short} (${aiModelName(q)} · ↑ ${q.h} bougies · ${q.n} en entrée)` }
  if (d?.id === 'ia') { const q = aiParamsOf(i.params); return `IA (${aiModelName(q)} · ↑ ${q.h} bougies · ${q.n} en entrée · ${q.source < 1 ? 'serveur' : 'navigateur'})` }
  return d ? `${d.short} (${d.params.map((p) => i.params[p.key]).join(', ')})` : i.id
}
