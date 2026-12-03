// Méthode 4 UT (réglages classiques) — chaque unité de temps répond à UNE question :
//   Daily = biais   : dans quel sens trader ?        → bougies (avalement, marteau / étoile filante, étoiles du matin / du soir)
//   H4    = lieu    : où attendre le prix ?          → figures (double sommet / creux, triangles) et zones de support / résistance
//   H1    = état    : repli ou compression ?         → moyennes 20 / 50, bandes de Bollinger 20 / 2
//   M15   = déclic  : est-ce le moment ?             → RSI 14 qui ressort de 30 (achat) ou de 70 (vente)
// Tout est CAUSAL : un signal n'utilise que des bougies clôturées à son heure (une figure n'existe qu'à la cassure).
// Mesures en ATR(14) pour être comparables d'une paire à l'autre.

import type { Candle } from './api'
import { sma } from './indicators'
import { detectZones, DEFAULT_ZONES, type Zone } from './zones'

export const D1 = 86400, H4 = 14400, H1 = 3600, M15 = 900
export const METHOD_TFS = [D1, H4, H1, M15] as const

export const SETTINGS = {
  atr: 14,
  biasDays: 5,            // un signal Daily reste valable 5 jours (sauf invalidation)
  pivot: 3,               // sommets / creux H4 : 3 bougies de chaque côté
  figureBars: 12,         // une figure H4 compte pendant 12 bougies (2 jours) après sa cassure
  zoneAtr: 1.0,           // « sur une zone » : à moins de 1 ATR H4 d'un support (achat) / d'une résistance (vente)
  ma: 20, maSlow: 50, bbK: 2, squeezePct: 0.2, squeezeLookback: 120,
  rsi: 14, rsiLo: 30, rsiHi: 70,
}

export type Side = 'up' | 'down'
export interface MethodEvent {
  tf: number
  time: number            // ouverture de la bougie qui confirme le signal
  side: Side | null       // null = neutre (ex. compression)
  name: string
  short: string           // texte du marqueur
  price?: number
  detail?: string
  score?: number          // déclencheurs 15m : étages alignés sur 4
  strong?: boolean
}

// ---- outils -------------------------------------------------------------------------------------
export function atrSeries(b: Candle[], n = SETTINGS.atr): (number | null)[] {
  const out: (number | null)[] = []
  let a: number | null = null
  for (let i = 0; i < b.length; i++) {
    const x = b[i]
    const tr = i === 0 ? x.high - x.low : Math.max(x.high - x.low, Math.abs(x.high - b[i - 1].close), Math.abs(x.low - b[i - 1].close))
    if (i < n - 1) { out.push(null); a = (a ?? 0) + tr; continue }
    a = i === n - 1 ? ((a ?? 0) + tr) / n : (a! * (n - 1) + tr) / n
    out.push(a)
  }
  return out
}

function rsiSeries(c: number[], n: number): (number | null)[] {
  const out: (number | null)[] = [null]
  let g = 0, l = 0
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0)
    if (i <= n) { g += up; l += dn; out.push(i === n ? (l === 0 ? 100 : 100 - 100 / (1 + g / l)) : null); if (i === n) { g /= n; l /= n } continue }
    g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n
    out.push(l === 0 ? 100 : 100 - 100 / (1 + g / l))
  }
  return out
}

/** Bougies clôturées à l'instant `now` (secondes). */
export function closedBars(b: Candle[], tf: number, now: number): Candle[] {
  let k = b.length
  while (k > 0 && b[k - 1].time + tf > now) k--
  return k === b.length ? b : b.slice(0, k)
}

/** Nombre de bougies clôturées à l'instant t (recherche dichotomique). */
function closedCount(b: Candle[], tf: number, t: number): number {
  let lo = 0, hi = b.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (b[m].time + tf <= t) lo = m + 1; else hi = m }
  return lo
}

// ---- Daily : bougies ---------------------------------------------------------------------------
export function candlePatterns(b: Candle[], tf = D1): MethodEvent[] {
  const A = atrSeries(b), out: MethodEvent[] = []
  const body = (x: Candle) => Math.abs(x.close - x.open)
  for (let i = 2; i < b.length; i++) {
    const a = A[i]
    if (a == null || a <= 0) continue
    const x = b[i], p = b[i - 1], q = b[i - 2], rng = x.high - x.low
    const up = x.close > x.open, dn = x.close < x.open
    const lowW = Math.min(x.open, x.close) - x.low, highW = x.high - Math.max(x.open, x.close)
    const ev = (side: Side, name: string, short: string) => out.push({ tf, time: x.time, side, name, short, price: side === 'up' ? x.low : x.high })
    // avalement : corps qui englobe le corps précédent de couleur opposée, et assez grand
    if (up && p.close < p.open && x.close >= p.open && x.open <= p.close && body(x) > body(p) && body(x) >= 0.5 * a) ev('up', 'Avalement haussier', 'Avalement')
    else if (dn && p.close > p.open && x.close <= p.open && x.open >= p.close && body(x) > body(p) && body(x) >= 0.5 * a) ev('down', 'Avalement baissier', 'Avalement')
    // marteau / étoile filante (pin bar) : longue mèche = rejet
    else if (rng >= 0.8 * a && lowW >= 2 * body(x) && lowW >= 0.6 * rng) ev('up', 'Marteau (rejet du bas)', 'Marteau')
    else if (rng >= 0.8 * a && highW >= 2 * body(x) && highW >= 0.6 * rng) ev('down', 'Étoile filante (rejet du haut)', 'Étoile filante')
    // étoile du matin / du soir : grande bougie, petite hésitation, reprise au-delà de la moitié
    else if (q.close < q.open && body(q) >= 0.5 * a && body(p) <= 0.3 * body(q) && up && x.close > (q.open + q.close) / 2) ev('up', 'Étoile du matin', 'Étoile du matin')
    else if (q.close > q.open && body(q) >= 0.5 * a && body(p) <= 0.3 * body(q) && dn && x.close < (q.open + q.close) / 2) ev('down', 'Étoile du soir', 'Étoile du soir')
  }
  return out
}

export interface Bias { side: Side | null; event: MethodEvent | null; text: string }

/** Biais Daily à partir des bougies clôturées : dernier signal de moins de `biasDays` jours, non invalidé. */
export function dailyBias(daily: Candle[], events: MethodEvent[]): Bias {
  const n = daily.length
  if (!n) return { side: null, event: null, text: 'pas de données' }
  const last = daily[n - 1].time
  const ev = [...events].reverse().find((e) => e.time <= last && (last - e.time) / D1 < SETTINGS.biasDays)
  if (!ev) return { side: null, event: null, text: `aucune bougie significative depuis ${SETTINGS.biasDays} jours` }
  const after = daily.filter((x) => x.time > ev.time)
  const broken = after.some((x) => (ev.side === 'up' ? x.close < ev.price! : x.close > ev.price!))
  if (broken) return { side: null, event: ev, text: `${ev.name} invalidé (clôture au-delà de sa mèche)` }
  return { side: ev.side, event: ev, text: ev.name }
}

// ---- H4 : figures ------------------------------------------------------------------------------
interface Pivot { i: number; price: number; hi: boolean }

function pivots(b: Candle[], k: number): Pivot[] {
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

/** Figures H4 confirmées par une clôture de cassure. Un pivot n'est connu que `pivot` bougies après coup. */
export function chartPatterns(b: Candle[], tf = H4): MethodEvent[] {
  const k = SETTINGS.pivot, A = atrSeries(b), P = pivots(b, k), out: MethodEvent[] = []
  const highs = P.filter((p) => p.hi), lows = P.filter((p) => !p.hi)
  const used = new Set<string>()
  const push = (i: number, side: Side, name: string, short: string, price: number, detail: string, key: string) => {
    if (used.has(key)) return
    used.add(key)
    out.push({ tf, time: b[i].time, side, name, short, price, detail })
  }
  // double sommet / double creux : deux pivots proches (≤ 0,5 ATR), séparés d'au moins 6 bougies, creux / pic
  // intermédiaire d'au moins 1,5 ATR ; confirmé quand une clôture franchit ce creux / pic (ligne de cou) dans les 20 bougies
  for (const [list, top] of [[highs, true], [lows, false]] as const) {
    for (let m = 1; m < list.length; m++) {
      const a = list[m - 1], c = list[m], at = A[c.i]
      if (at == null || c.i - a.i < 6 || Math.abs(a.price - c.price) > 0.5 * at) continue
      let neck = top ? Infinity : -Infinity
      for (let j = a.i; j <= c.i; j++) neck = top ? Math.min(neck, b[j].low) : Math.max(neck, b[j].high)
      const height = top ? Math.max(a.price, c.price) - neck : neck - Math.min(a.price, c.price)
      if (height < 1.5 * at) continue
      for (let j = c.i + k; j < Math.min(b.length, c.i + k + 20); j++) {
        if (top ? b[j].high > Math.max(a.price, c.price) : b[j].low < Math.min(a.price, c.price)) break   // figure annulée
        if (top ? b[j].close < neck : b[j].close > neck) {
          push(j, top ? 'down' : 'up', top ? 'Double sommet' : 'Double creux', top ? 'Double sommet' : 'Double creux', neck,
               `ligne de cou ${neck.toFixed(5)} · objectif ${(top ? neck - height : neck + height).toFixed(5)}`, `d${a.i}-${c.i}`)
          break
        }
      }
    }
  }
  // triangles : deux derniers sommets et deux derniers creux connus ; cassure d'une des deux droites
  for (let i = 2 * k + 10; i < b.length; i++) {
    const at = A[i]
    if (at == null) continue
    const hs = highs.filter((p) => p.i + k <= i - 1).slice(-2), ls = lows.filter((p) => p.i + k <= i - 1).slice(-2)
    if (hs.length < 2 || ls.length < 2 || i - Math.min(hs[0].i, ls[0].i) > 60) continue
    const dh = hs[1].price - hs[0].price, dl = ls[1].price - ls[0].price, flat = 0.3 * at
    const kind = dh < -flat && dl > flat ? 'symétrique' : Math.abs(dh) <= flat && dl > flat ? 'ascendant' : dh < -flat && Math.abs(dl) <= flat ? 'descendant' : null
    if (!kind) continue
    const lineAt = (p0: Pivot, p1: Pivot, x: number) => p0.price + ((p1.price - p0.price) * (x - p0.i)) / (p1.i - p0.i)
    const top = lineAt(hs[0], hs[1], i), bot = lineAt(ls[0], ls[1], i)
    if (top - bot < 0.5 * at) continue                                    // triangle déjà refermé
    const key = `t${hs[0].i}-${hs[1].i}-${ls[0].i}-${ls[1].i}`
    const prevTop = lineAt(hs[0], hs[1], i - 1), prevBot = lineAt(ls[0], ls[1], i - 1)
    if (b[i].close > top + 0.1 * at && b[i - 1].close <= prevTop + 0.1 * at)
      push(i, 'up', `Triangle ${kind} — cassure haussière`, 'Triangle ↑', top, `bord haut ${top.toFixed(5)}`, key)
    else if (b[i].close < bot - 0.1 * at && b[i - 1].close >= prevBot - 0.1 * at)
      push(i, 'down', `Triangle ${kind} — cassure baissière`, 'Triangle ↓', bot, `bord bas ${bot.toFixed(5)}`, key)
  }
  return out.sort((x, y) => x.time - y.time)
}

export interface Location { side: Side | null; text: string; zone: Zone | null; figure: MethodEvent | null }

/** Lieu H4 à l'instant donné : figure récente, ou prix sur une zone (support → achat, résistance → vente). */
export function h4Location(h4: Candle[], figures: MethodEvent[], price: number): Location {
  if (h4.length < 50) return { side: null, text: 'pas assez de données', zone: null, figure: null }
  const last = h4[h4.length - 1].time
  const fig = [...figures].reverse().find((f) => f.time <= last && (last - f.time) / H4 < SETTINGS.figureBars) ?? null
  const a = atrSeries(h4)[h4.length - 1] ?? 0
  const zones = detectZones(h4, { ...DEFAULT_ZONES, enabled: true })
  let best: { z: Zone; d: number; side: Side } | null = null
  for (const z of zones) {
    const dSup = price - z.high, dRes = z.low - price
    if (price >= z.low && price <= z.high) { best = { z, d: 0, side: z.supports >= z.resists ? 'up' : 'down' }; break }
    if (dSup > 0 && dSup <= SETTINGS.zoneAtr * a && (!best || dSup < best.d)) best = { z, d: dSup, side: 'up' }
    if (dRes > 0 && dRes <= SETTINGS.zoneAtr * a && (!best || dRes < best.d)) best = { z, d: dRes, side: 'down' }
  }
  if (fig) return { side: fig.side, text: fig.name, zone: best?.z ?? null, figure: fig }
  if (best) return { side: best.side, text: best.side === 'up' ? `sur un support (${best.z.touches} touches)` : `sous une résistance (${best.z.touches} touches)`, zone: best.z, figure: null }
  return { side: null, text: 'ni figure récente ni zone proche', zone: null, figure: null }
}

// ---- H1 : moyennes et Bollinger -----------------------------------------------------------------
export type H1State = 'repli-haussier' | 'repli-baissier' | 'compression' | 'extension-haussiere' | 'extension-baissiere' | 'neutre'
export const H1_TEXT: Record<H1State, string> = {
  'repli-haussier': 'repli dans une hausse (prix revenu sur la moyenne 20)',
  'repli-baissier': 'repli dans une baisse (prix revenu sur la moyenne 20)',
  compression: 'compression (bandes de Bollinger resserrées)',
  'extension-haussiere': 'extension haussière (au-delà de la bande haute)',
  'extension-baissiere': 'extension baissière (au-delà de la bande basse)',
  neutre: 'rien de particulier',
}

export function h1States(b: Candle[]): H1State[] {
  const c = b.map((x) => x.close), m20 = sma(c, SETTINGS.ma), m50 = sma(c, SETTINGS.maSlow)
  const sd = c.map((_, i) => {
    if (i < SETTINGS.ma - 1) return null
    const w = c.slice(i - SETTINGS.ma + 1, i + 1), mu = w.reduce((s, v) => s + v, 0) / w.length
    return Math.sqrt(w.reduce((s, v) => s + (v - mu) ** 2, 0) / w.length)
  })
  const width = c.map((_, i) => (m20[i] != null && sd[i] != null ? (2 * SETTINGS.bbK * sd[i]!) / m20[i]! : null))
  return b.map((x, i) => {
    const mid = m20[i], slow = m50[i], s = sd[i], w = width[i]
    if (mid == null || slow == null || s == null || w == null) return 'neutre'
    const upB = mid + SETTINGS.bbK * s, loB = mid - SETTINGS.bbK * s
    if (x.close > upB) return 'extension-haussiere'
    if (x.close < loB) return 'extension-baissiere'
    if (mid > slow && x.low <= mid && x.close >= loB) return 'repli-haussier'
    if (mid < slow && x.high >= mid && x.close <= upB) return 'repli-baissier'
    const hist = width.slice(Math.max(0, i - SETTINGS.squeezeLookback), i + 1).filter((v): v is number => v != null).sort((a, z) => a - z)
    if (hist.length >= 40 && w <= hist[Math.floor(SETTINGS.squeezePct * (hist.length - 1))]) return 'compression'
    return 'neutre'
  })
}

/** L'état H1 va-t-il dans le sens `side` ? (la compression convient aux deux sens) */
const h1Fits = (s: H1State, side: Side) => s === 'compression' || s === (side === 'up' ? 'repli-haussier' : 'repli-baissier')

// ---- assemblage ----------------------------------------------------------------------------------
export interface MethodResult {
  now: number
  bias: Bias
  location: Location
  h1: H1State
  trigger: { side: Side | null; text: string; event: MethodEvent | null }
  verdict: { side: Side | null; score: number; text: string }
  events: Record<number, MethodEvent[]>   // marqueurs par UT
  signals: MethodEvent[]                  // déclencheurs 15m avec score
}

export function computeMethod(data: Record<number, Candle[]>, now = Date.now() / 1000): MethodResult {
  const d1 = closedBars(data[D1] ?? [], D1, now), h4 = closedBars(data[H4] ?? [], H4, now)
  const h1 = closedBars(data[H1] ?? [], H1, now), m15 = closedBars(data[M15] ?? [], M15, now)
  const candles = candlePatterns(d1), figures = chartPatterns(h4), states = h1States(h1)

  // H1 : marqueur à l'entrée dans un état utile (pas à chaque bougie)
  const h1Events: MethodEvent[] = []
  states.forEach((s, i) => {
    if (i === 0 || s === states[i - 1] || !['repli-haussier', 'repli-baissier', 'compression'].includes(s)) return
    h1Events.push({ tf: H1, time: h1[i].time, side: s === 'repli-haussier' ? 'up' : s === 'repli-baissier' ? 'down' : null,
                    name: H1_TEXT[s], short: s === 'compression' ? 'Compression' : 'Repli' })
  })

  // M15 : déclencheurs RSI et alignement des étages à leur heure (bougies supérieures clôturées à cet instant)
  const r = rsiSeries(m15.map((x) => x.close), SETTINGS.rsi)
  const signals: MethodEvent[] = []
  for (let i = 1; i < m15.length; i++) {
    const a = r[i - 1], c = r[i]
    if (a == null || c == null) continue
    const side: Side | null = a < SETTINGS.rsiLo && c >= SETTINGS.rsiLo ? 'up' : a > SETTINGS.rsiHi && c <= SETTINGS.rsiHi ? 'down' : null
    if (!side) continue
    const t = m15[i].time + M15
    const dN = closedCount(d1, D1, t), hN = closedCount(h4, H4, t), h1N = closedCount(h1, H1, t)
    const bias = dailyBias(d1.slice(0, dN), candles.filter((e) => e.time + D1 <= t))
    const loc = h4Location(h4.slice(0, hN), figures.filter((e) => e.time + H4 <= t), m15[i].close)
    const st = h1N ? states[h1N - 1] : 'neutre'
    const parts = [bias.side === side, loc.side === side, h1Fits(st, side)]
    const score = 1 + parts.filter(Boolean).length
    signals.push({ tf: M15, time: m15[i].time, side, name: `RSI ${side === 'up' ? 'ressort de 30' : 'ressort de 70'}`,
                   short: `RSI ${score}/4`, score, strong: score === 4, price: m15[i].close,
                   detail: `Daily ${parts[0] ? '✓' : '✗'} · H4 ${parts[1] ? '✓' : '✗'} · H1 ${parts[2] ? '✓' : '✗'} · 15m ✓` })
  }

  // état actuel
  const price = m15[m15.length - 1]?.close ?? h1[h1.length - 1]?.close ?? 0
  const bias = dailyBias(d1, candles)
  const location = h4Location(h4, figures, price)
  const h1Now = states[states.length - 1] ?? 'neutre'
  const lastSig = signals[signals.length - 1] ?? null
  const fresh = lastSig && now - (lastSig.time + M15) < 4 * M15        // déclencheur de moins d'une heure
  const trigger = fresh ? { side: lastSig!.side, text: lastSig!.name, event: lastSig } : { side: null, text: 'pas de déclencheur récent (RSI)', event: lastSig }
  const want = bias.side
  let verdict: MethodResult['verdict']
  if (!want) verdict = { side: null, score: 0, text: 'Pas de biais Daily : on attend une bougie significative.' }
  else {
    const ok = [true, location.side === want, h1Fits(h1Now, want), trigger.side === want]
    const score = ok.filter(Boolean).length
    const sens = want === 'up' ? 'ACHAT' : 'VENTE'
    verdict = { side: want, score, text: score === 4 ? `Signal ${sens} : les 4 étages sont alignés.`
      : `Biais ${want === 'up' ? 'haussier' : 'baissier'} : ${score}/4 étages alignés, on attend ${[!ok[1] && 'le lieu H4', !ok[2] && "l'état H1", !ok[3] && 'le déclencheur 15m'].filter(Boolean).join(', ')}.` }
  }
  return { now, bias, location, h1: h1Now, trigger, verdict, events: { [D1]: candles, [H4]: figures, [H1]: h1Events, [M15]: signals }, signals }
}
