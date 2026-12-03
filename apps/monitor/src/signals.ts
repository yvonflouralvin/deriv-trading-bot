// Outils de signaux : des règles d'entrée configurables, calculées sur les bougies de l'unité de temps affichée.
// Chaque outil donne des signaux d'achat / vente sur bougies CLÔTURÉES (la bougie en cours est ignorée), et peut
// simuler une sortie (objectif / stop en pips, un trade à la fois) pour voir ce qu'aurait donné la règle sur
// l'historique chargé. Ce bilan est indicatif : il ne remplace pas une évaluation sur un long historique.

import type { Candle } from './api'
import { bollingerSeries, rsiSeries, type IndicatorParam } from './indicators'

export interface ToolSignal {
  time: number                  // ouverture de la bougie du signal (le signal est connu à sa clôture)
  side: 'up' | 'down'
  price: number                 // clôture de la bougie = prix d'entrée
  detail: string                // ex. « RSI 34,2 · bande basse 1,08113 »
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
  /** signaux bruts : indices des bougies et sens */
  detect: (bars: Candle[], p: Record<string, number>, pip: number) => { i: number; side: 'up' | 'down'; detail: string }[]
}

export interface SignalInstance {
  uid: string
  id: string
  params: Record<string, number>
  visible: boolean
  tfs?: number[]                // unités de temps où l'outil est affiché ; absent = toutes
}

const fr = (v: number, d: number) => v.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })

// paramètres de sortie communs à tous les outils
const EXIT_PARAMS: IndicatorParam[] = [
  { key: 'tp', label: 'Objectif (pips, 0 = aucun)', default: 10, min: 0, max: 5000, step: 1 },
  { key: 'sl', label: 'Stop (pips, 0 = aucun)', default: 20, min: 0, max: 5000, step: 1 },
  { key: 'one', label: 'Un trade à la fois (1 = oui)', default: 1, min: 0, max: 1, step: 1 },
  { key: 'cost', label: 'Frais par trade (pips)', default: 2.6, min: 0, max: 100, step: 0.1 },
]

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
      ...EXIT_PARAMS,
    ],
    color: { up: '#00bcd4', down: '#ff9800' },
    detect: (b, p) => {
      const cl = b.map((x) => x.close)
      const r = rsiSeries(cl, p.rsi), bb = bollingerSeries(cl, p.bb, p.k)
      const out: { i: number; side: 'up' | 'down'; detail: string }[] = []
      for (let i = 0; i < b.length; i++) {
        const v = r[i], lo = bb.low[i], up = bb.up[i]
        if (v == null || lo == null || up == null) continue
        const px = (x: number) => x.toFixed(x >= 100 ? 3 : 5)
        if (v < p.buy && b[i].low <= lo) out.push({ i, side: 'up', detail: `RSI ${fr(v, 1)} · bande basse ${px(lo)}` })
        else if (v > p.sell && b[i].high >= up) out.push({ i, side: 'down', detail: `RSI ${fr(v, 1)} · bande haute ${px(up)}` })
      }
      return out
    },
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
  if (d.id === 'rsi-bol') {
    const q = s.params
    return `${d.short} (RSI ${q.rsi} <${q.buy} / >${q.sell} · BB ${q.bb}, ${q.k})`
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
  const exits = tp != null || sl != null
  const one = exits && q.one >= 1
  const list: ToolSignal[] = []
  const st: SignalStats = { signals: 0, trades: 0, wins: 0, losses: 0, open: 0, grossPips: 0, netPips: 0 }
  let busyUntil = -1
  for (const r of raw) {
    if (one && r.i <= busyUntil) continue
    const x = closed[r.i], sign = r.side === 'up' ? 1 : -1, entry = x.close
    const sig: ToolSignal = { time: x.time, side: r.side, price: entry, detail: r.detail }
    let j = r.i + 1
    if (exits) {
      for (; j < bars.length; j++) {
        const b = bars[j]
        const hitS = sl != null && (sign === 1 ? b.low <= entry - sl : b.high >= entry + sl)
        const hitT = tp != null && (sign === 1 ? b.high >= entry + tp : b.low <= entry - tp)
        if (j === bars.length - 1 && !hitS && !hitT) break          // bougie en cours : pas encore clôturé
        if (hitS || hitT) {
          const px = hitS ? entry - sign * sl! : entry + sign * tp!
          sig.exit = { time: b.time, price: px, pips: (sign * (px - entry)) / pip, kind: hitS ? 'sl' : 'tp' }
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
