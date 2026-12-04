// Outils de signaux : des règles d'entrée configurables, calculées sur les bougies de l'unité de temps affichée.
// Chaque outil donne des signaux d'achat / vente sur bougies CLÔTURÉES (la bougie en cours est ignorée), et peut
// simuler une sortie (objectif / stop en pips, un trade à la fois) pour voir ce qu'aurait donné la règle sur
// l'historique chargé. Ce bilan est indicatif : il ne remplace pas une évaluation sur un long historique.

import type { Candle } from './api'
import { atrSeries, bollingerSeries, rsiSeries, type IndicatorParam } from './indicators'

export interface ToolSignal {
  time: number                  // ouverture de la bougie du signal (le signal est connu à sa clôture)
  side: 'up' | 'down'
  price: number                 // clôture de la bougie = prix d'entrée
  detail: string                // ex. « RSI 34,2 · bande basse 1,08113 »
  label?: string                // nom court du motif (ex. « Avalement ») ; sinon le nom de l'outil
  exit?: { time: number; price: number; pips: number; kind: 'tp' | 'sl' }
  open?: boolean                // trade encore en cours sur la dernière bougie
}

export interface SignalStats {
  signals: number               // signaux affichés
  trades: number                // trades clôturés
  wins: number
  losses: number
  open: number
  grossPips: number
  netPips: number               // après frais (paramètre « Frais »)
}

export interface SignalResult { uid: string; label: string; tf: number; bars: number; list: ToolSignal[]; stats: SignalStats }

export interface SignalToolDef {
  id: string
  name: string
  short: string
  description: string
  params: IndicatorParam[]
  color: { up: string; down: string }
  note: string                  // ce que nos évaluations en disent (affiché sous le bilan)
  /** signaux bruts : indice de la bougie, sens ; une figure peut proposer son objectif et son stop (prix) */
  detect: (bars: Candle[], p: Record<string, number>, pip: number) => RawSignal[]
}

export interface RawSignal { i: number; side: 'up' | 'down'; detail: string; label?: string; target?: number; stop?: number }

export interface SignalInstance {
  uid: string
  id: string
  params: Record<string, number>
  visible: boolean
  tfs?: number[]                // unités de temps où l'outil est affiché ; absent = toutes
}

const fr = (v: number, d: number) => v.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })

const px = (x: number) => x.toFixed(x >= 100 ? 3 : 5)
const onOff = (key: string, label: string, def = 1): IndicatorParam => ({ key, label: `${label} (1 = oui)`, default: def, min: 0, max: 1, step: 1 })

// paramètres de sortie communs à tous les outils
const exitParams = (tp: number, sl: number): IndicatorParam[] => [
  { key: 'tp', label: 'Objectif (pips, 0 = aucun)', default: tp, min: 0, max: 5000, step: 1 },
  { key: 'sl', label: 'Stop (pips, 0 = aucun)', default: sl, min: 0, max: 5000, step: 1 },
  onOff('one', 'Un trade à la fois'),
  { key: 'cost', label: 'Frais par trade (pips)', default: 2.6, min: 0, max: 100, step: 0.1 },
]

// ---- chandeliers ------------------------------------------------------------------------------------
function candles(b: Candle[], p: Record<string, number>): RawSignal[] {
  const A = atrSeries(b, p.atr), out: RawSignal[] = []
  const body = (x: Candle) => Math.abs(x.close - x.open)
  for (let i = 2; i < b.length; i++) {
    const a = A[i]
    if (a == null || a <= 0) continue
    const x = b[i], q1 = b[i - 1], q2 = b[i - 2], rng = x.high - x.low
    const up = x.close > x.open, dn = x.close < x.open
    const lowW = Math.min(x.open, x.close) - x.low, highW = x.high - Math.max(x.open, x.close)
    const ev = (side: 'up' | 'down', label: string, detail: string) => out.push({ i, side, label, detail })
    const bodyAtr = `corps ${fr(body(x) / a, 2)} ATR`
    // avalement : corps qui englobe le corps précédent de couleur opposée, et assez grand
    if (p.engulf && up && q1.close < q1.open && x.close >= q1.open && x.open <= q1.close && body(x) > body(q1) && body(x) >= p.engulfAtr * a)
      ev('up', 'Avalement', `Avalement haussier · ${bodyAtr}`)
    else if (p.engulf && dn && q1.close > q1.open && x.close <= q1.open && x.open >= q1.close && body(x) > body(q1) && body(x) >= p.engulfAtr * a)
      ev('down', 'Avalement', `Avalement baissier · ${bodyAtr}`)
    // marteau / étoile filante (pin bar) : longue mèche = rejet
    else if (p.pin && rng >= p.pinAtr * a && lowW >= p.wick * body(x) && lowW >= 0.6 * rng)
      ev('up', 'Marteau', `Marteau (rejet du bas) · mèche ${fr(lowW / a, 2)} ATR`)
    else if (p.pin && rng >= p.pinAtr * a && highW >= p.wick * body(x) && highW >= 0.6 * rng)
      ev('down', 'Étoile filante', `Étoile filante (rejet du haut) · mèche ${fr(highW / a, 2)} ATR`)
    // étoile du matin / du soir : grande bougie, petite hésitation, reprise au-delà de la moitié
    else if (p.star && q2.close < q2.open && body(q2) >= p.engulfAtr * a && body(q1) <= 0.3 * body(q2) && up && x.close > (q2.open + q2.close) / 2)
      ev('up', 'Étoile du matin', 'Étoile du matin (3 bougies)')
    else if (p.star && q2.close > q2.open && body(q2) >= p.engulfAtr * a && body(q1) <= 0.3 * body(q2) && dn && x.close < (q2.open + q2.close) / 2)
      ev('down', 'Étoile du soir', 'Étoile du soir (3 bougies)')
  }
  return out
}

// ---- figures ------------------------------------------------------------------------------------------
interface Pivot { i: number; price: number; hi: boolean }

/** Sommets / creux : plus haut (bas) que les k bougies de chaque côté. Connu seulement k bougies après coup. */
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

/** Figures confirmées par une clôture de cassure ; objectif = hauteur reportée, stop = au-delà de la figure. */
function figures(b: Candle[], p: Record<string, number>): RawSignal[] {
  const k = Math.max(1, Math.round(p.pivot)), A = atrSeries(b, p.atr), P = pivots(b, k), out: RawSignal[] = []
  const highs = P.filter((x) => x.hi), lows = P.filter((x) => !x.hi)
  const used = new Set<string>()
  const push = (key: string, s: RawSignal) => { if (!used.has(key)) { used.add(key); out.push(s) } }
  // double sommet / creux : deux pivots proches, séparés d'au moins 6 bougies, creux / pic intermédiaire assez profond ;
  // confirmé quand une clôture franchit ce creux / pic (ligne de cou) dans les `wait` bougies
  if (p.double) {
    for (const [list, top] of [[highs, true], [lows, false]] as const) {
      for (let m = 1; m < list.length; m++) {
        const a = list[m - 1], c = list[m], at = A[c.i]
        if (at == null || c.i - a.i < 6 || Math.abs(a.price - c.price) > p.tol * at) continue
        let neck = top ? Infinity : -Infinity
        for (let j = a.i; j <= c.i; j++) neck = top ? Math.min(neck, b[j].low) : Math.max(neck, b[j].high)
        const ext = top ? Math.max(a.price, c.price) : Math.min(a.price, c.price)
        const height = Math.abs(ext - neck)
        if (height < p.height * at) continue
        for (let j = c.i + k; j < Math.min(b.length, c.i + k + p.wait); j++) {
          if (top ? b[j].high > ext : b[j].low < ext) break                                  // figure annulée
          if (top ? b[j].close < neck : b[j].close > neck) {
            const target = top ? neck - height : neck + height
            push(`d${a.i}-${c.i}`, { i: j, side: top ? 'down' : 'up', label: top ? 'Double sommet' : 'Double creux', target, stop: ext,
              detail: `${top ? 'Double sommet' : 'Double creux'} · ligne de cou ${px(neck)} · objectif ${px(target)} · stop ${px(ext)}` })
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
      if (b[i].close > top + 0.1 * at && b[i - 1].close <= prevTop + 0.1 * at)
        push(key, { i, side: 'up', label: 'Triangle ↑', target: top + height, stop: bot,
          detail: `Triangle ${kind}, cassure haussière · bord haut ${px(top)} · objectif ${px(top + height)} · stop ${px(bot)}` })
      else if (b[i].close < bot - 0.1 * at && b[i - 1].close >= prevBot - 0.1 * at)
        push(key, { i, side: 'down', label: 'Triangle ↓', target: bot - height, stop: top,
          detail: `Triangle ${kind}, cassure baissière · bord bas ${px(bot)} · objectif ${px(bot - height)} · stop ${px(top)}` })
    }
  }
  return out.sort((x, y) => x.i - y.i)
}

export const SIGNAL_TOOLS: SignalToolDef[] = [
  {
    id: 'rsi-bol', name: 'RSI / Bollinger', short: 'RSI/BOL',
    description: 'Achat quand le RSI est sous le seuil bas ET que la bougie touche la bande basse de Bollinger ; '
      + 'vente quand le RSI est au-dessus du seuil haut ET que la bougie touche la bande haute. Entrée à la clôture.',
    params: [
      { key: 'rsi', label: 'RSI : période', default: 14, min: 2, max: 200 },
      { key: 'buy', label: 'RSI : achat sous', default: 40, min: 0, max: 100 },
      { key: 'sell', label: 'RSI : vente au-dessus de', default: 70, min: 0, max: 100 },
      { key: 'bb', label: 'Bollinger : période', default: 20, min: 2, max: 500 },
      { key: 'k', label: 'Bollinger : écarts-types', default: 2, min: 0.5, max: 5, step: 0.1 },
      ...exitParams(10, 20),
    ],
    color: { up: '#00bcd4', down: '#ff9800' },
    note: 'Sur un an (3 paires forex, 15m à Daily), cette règle n\'a pas fait mieux que des entrées au hasard.',
    detect: (b, p) => {
      const cl = b.map((x) => x.close)
      const r = rsiSeries(cl, p.rsi), bb = bollingerSeries(cl, p.bb, p.k)
      const out: RawSignal[] = []
      for (let i = 0; i < b.length; i++) {
        const v = r[i], lo = bb.low[i], up = bb.up[i]
        if (v == null || lo == null || up == null) continue
        if (v < p.buy && b[i].low <= lo) out.push({ i, side: 'up', detail: `RSI ${fr(v, 1)} · bande basse ${px(lo)}` })
        else if (v > p.sell && b[i].high >= up) out.push({ i, side: 'down', detail: `RSI ${fr(v, 1)} · bande haute ${px(up)}` })
      }
      return out
    },
  },
  {
    id: 'bougies', name: 'Chandeliers (bougies)', short: 'Bougies',
    description: 'Motifs de bougies classiques, à la clôture : avalement (le corps englobe le précédent, de couleur opposée), '
      + 'marteau / étoile filante (longue mèche de rejet), étoile du matin / du soir (3 bougies). Tailles mesurées en ATR.',
    params: [
      onOff('engulf', 'Avalements'),
      onOff('pin', 'Marteaux / étoiles filantes'),
      onOff('star', 'Étoiles du matin / du soir'),
      { key: 'engulfAtr', label: 'Corps minimum (× ATR)', default: 0.5, min: 0, max: 5, step: 0.1 },
      { key: 'pinAtr', label: 'Taille mini d\'un marteau (× ATR)', default: 0.8, min: 0, max: 5, step: 0.1 },
      { key: 'wick', label: 'Mèche / corps minimum', default: 2, min: 1, max: 10, step: 0.5 },
      { key: 'atr', label: 'ATR : période', default: 14, min: 2, max: 200 },
      ...exitParams(20, 20),
    ],
    color: { up: '#66bb6a', down: '#ec407a' },
    note: 'Évaluation sur un an (3 paires, Daily) : les bougies seules n\'annonçaient pas la direction mieux que le hasard.',
    detect: (b, p) => candles(b, p),
  },
  {
    id: 'figures', name: 'Figures chartistes', short: 'Figures',
    description: 'Double sommet / double creux et triangles (symétrique, ascendant, descendant), signalés à la CASSURE '
      + '(clôture au-delà de la ligne de cou ou du bord). Option : objectif = hauteur de la figure reportée, stop = au-delà de la figure.',
    params: [
      onOff('double', 'Doubles sommets / creux'),
      onOff('triangle', 'Triangles'),
      { key: 'pivot', label: 'Sommets / creux : bougies de chaque côté', default: 3, min: 1, max: 20 },
      { key: 'tol', label: 'Écart max entre les 2 sommets (× ATR)', default: 0.5, min: 0.1, max: 3, step: 0.1 },
      { key: 'height', label: 'Hauteur minimum (× ATR)', default: 1.5, min: 0.5, max: 10, step: 0.1 },
      { key: 'wait', label: 'Attente max de la cassure (bougies)', default: 20, min: 1, max: 200 },
      { key: 'atr', label: 'ATR : période', default: 14, min: 2, max: 200 },
      onOff('figTp', 'Objectif = hauteur de la figure'),
      onOff('figSl', 'Stop = au-delà de la figure'),
      ...exitParams(0, 0),
    ],
    color: { up: '#42a5f5', down: '#ffa726' },
    note: 'Évaluation sur un an (3 paires, H4, 48 h) : légèrement positif (+0,4 ATR) mais dans la marge d\'erreur. Piste à confirmer sur un long historique.',
    detect: (b, p) => figures(b, p),
  },
]

export const signalToolDef = (id: string) => SIGNAL_TOOLS.find((d) => d.id === id)

export function newSignalTool(id: string): SignalInstance {
  const d = signalToolDef(id)!
  return { uid: `${id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, id,
           params: Object.fromEntries(d.params.map((x) => [x.key, x.default])), visible: true }
}

export function signalToolLabel(s: SignalInstance): string {
  const d = signalToolDef(s.id)
  if (!d) return s.id
  const q = { ...Object.fromEntries(d.params.map((x) => [x.key, x.default])), ...s.params }
  if (d.id === 'rsi-bol') return `${d.short} (RSI ${q.rsi} <${q.buy} / >${q.sell} · BB ${q.bb}, ${q.k})`
  if (d.id === 'bougies') {
    const on = [q.engulf && 'avalements', q.pin && 'marteaux', q.star && 'étoiles'].filter(Boolean)
    return `${d.short} (${on.length ? on.join(', ') : 'aucun motif'})`
  }
  if (d.id === 'figures') {
    const on = [q.double && 'doubles', q.triangle && 'triangles'].filter(Boolean)
    return `${d.short} (${on.length ? on.join(', ') : 'aucune'} · pivots ${q.pivot})`
  }
  return d.short
}

/**
 * Signaux d'un outil sur `bars` (la dernière bougie, en cours de formation, est ignorée) et sortie simulée :
 * objectif / stop en pips suivis sur les bougies suivantes ; si les deux sont touchés dans la même bougie, on compte
 * le stop (prudent). « Un trade à la fois » : les signaux reçus pendant un trade ouvert sont ignorés.
 */
export function computeSignals(s: SignalInstance, bars: Candle[], pip: number, tf: number): SignalResult | null {
  const d = signalToolDef(s.id)
  if (!d) return null
  const q = { ...Object.fromEntries(d.params.map((x) => [x.key, x.default])), ...s.params }
  const closed = bars.slice(0, -1)
  const raw = d.detect(closed, q, pip)
  const tp = q.tp > 0 ? q.tp * pip : null, sl = q.sl > 0 ? q.sl * pip : null
  const exits = tp != null || sl != null || Boolean(q.figTp) || Boolean(q.figSl)
  const one = exits && q.one >= 1
  const list: ToolSignal[] = []
  const st: SignalStats = { signals: 0, trades: 0, wins: 0, losses: 0, open: 0, grossPips: 0, netPips: 0 }
  let busyUntil = -1
  for (const r of raw) {
    if (one && r.i <= busyUntil) continue
    const x = closed[r.i], sign = r.side === 'up' ? 1 : -1, entry = x.close
    const sig: ToolSignal = { time: x.time, side: r.side, price: entry, detail: r.detail, label: r.label }
    // niveaux de sortie (prix) : ceux de la figure si demandés et du bon côté, sinon en pips
    const tpPx = q.figTp && r.target != null && sign * (r.target - entry) > 0 ? r.target : tp != null ? entry + sign * tp : null
    const slPx = q.figSl && r.stop != null && sign * (entry - r.stop) > 0 ? r.stop : sl != null ? entry - sign * sl : null
    let j = r.i + 1
    if (tpPx != null || slPx != null) {
      for (; j < bars.length; j++) {
        const b = bars[j]
        const hitS = slPx != null && (sign === 1 ? b.low <= slPx : b.high >= slPx)
        const hitT = tpPx != null && (sign === 1 ? b.high >= tpPx : b.low <= tpPx)
        if (j === bars.length - 1 && !hitS && !hitT) break          // bougie en cours : pas encore clôturé
        if (hitS || hitT) {
          const out = hitS ? slPx! : tpPx!
          sig.exit = { time: b.time, price: out, pips: (sign * (out - entry)) / pip, kind: hitS ? 'sl' : 'tp' }
          break
        }
      }
      if (sig.exit) {
        st.trades++
        if (sig.exit.pips > 0) st.wins++; else st.losses++
        st.grossPips += sig.exit.pips
        st.netPips += sig.exit.pips - q.cost
        busyUntil = j
      } else {
        sig.open = true; st.open++
        busyUntil = Infinity
      }
    }
    list.push(sig)
  }
  st.signals = list.length
  return { uid: s.uid, label: signalToolLabel(s), tf, bars: closed.length, list, stats: st }
}
