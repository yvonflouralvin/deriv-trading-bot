// Outils de signaux : des règles d'entrée configurables, calculées sur les bougies de l'unité de temps affichée.
// Chaque outil donne des signaux d'achat / vente sur bougies CLÔTURÉES (la bougie en cours est ignorée), et peut
// simuler une sortie (objectif / stop en pips, un trade à la fois) pour voir ce qu'aurait donné la règle sur
// l'historique chargé. Ce bilan est indicatif : il ne remplace pas une évaluation sur un long historique.

import { suppressorCheck, type Suppressor } from './suppressors'
import { moneyGate, type MoneyRule } from './moneyManagement'
import { lossOptHedges, type LossOpt } from './lossOpt'
import type { Candle } from './api'
import { aiModelName, aiParamDefs, aiParamsOf, aiServerParamDefs, atrSeries, bollingerSeries, rsiSeries, type IndicatorParam } from './indicators'
import { aiContext, aiResult, aiServerSeries, closedCandles } from './aiClient'
import { detectFigures, figureParams } from './figures'
import { DERIV_FEES, tradeCalc } from './instruments'
import { compression, roundLevels, shocks } from './structureSignals'

export interface ToolSignal {
  time: number                  // ouverture de la bougie du signal (le signal est connu à sa clôture)
  side: 'up' | 'down'
  price: number                 // clôture de la bougie = prix d'entrée
  detail: string                // ex. « RSI 34,2 · bande basse 1,08113 »
  label?: string                // nom court du motif (ex. « Avalement ») ; sinon le nom de l'outil
  exit?: { time: number; price: number; pips: number; kind: 'tp' | 'sl' | 'close' }   // close = fermeture générale (hedging)
  open?: boolean                // trade encore en cours sur la dernière bougie
  tp?: number                   // niveaux de sortie (prix) du trade simulé
  sl?: number
  mark?: boolean                // repère seulement (ex. signal de l'UT supérieure recherché) : ni trade ni bilan
  lot?: number                  // multiplicateur du lot de base (hedging) ; absent = 1
  of?: number                   // hedge de loss optimisation : heure (time) du trade principal couvert
  blocked?: string              // trade NON pris : bloqué par un suppresseur de biais ou le money management (raison) ; résultat simulé à part
}

export interface SignalStats {
  signals: number               // signaux affichés
  trades: number                // trades clôturés
  wins: number
  losses: number
  open: number
  grossPips: number
  netPips: number               // après frais (paramètre « Frais »)
  blocked: { signals: number; trades: number; wins: number; grossPips: number; netPips: number }   // trades non pris (suppresseurs)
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
  /** outil qui gère lui-même ses trades (ex. hedging) : liste complète des trades, sorties comprises */
  simulate?: (bars: Candle[], p: Record<string, number>, pip: number, f?: EntryFilters) => ToolSignal[]
}

export interface RawSignal { i: number; side: 'up' | 'down'; detail: string; label?: string; target?: number; stop?: number; mark?: boolean }

export interface SignalInstance {
  uid: string
  id: string
  params: Record<string, number>
  visible: boolean
  tfs?: number[]                // unités de temps où l'outil est affiché ; absent = toutes
  suppressors?: Suppressor[]    // suppresseurs de biais : conditions où le trade n'est pas pris
  money?: MoneyRule[]           // money management : limites par jour (trades, tranche horaire, perte)
  lossOpt?: LossOpt             // loss optimisation : hedges partiels quand le trade part en perte
}

const fr = (v: number, d: number) => v.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })

const px = (x: number) => x.toFixed(x >= 100 ? 3 : 5)
const onOff = (key: string, label: string, def = 1): IndicatorParam => ({ key, label: `${label} (1 = oui)`, default: def, min: 0, max: 1, step: 1 })

// paramètres de sortie communs à tous les outils
const exitParams = (tp: number, sl: number): IndicatorParam[] => [
  { key: 'tp', label: 'Objectif (pips, 0 = aucun)', default: tp, min: 0, max: 5000, step: 1 },
  { key: 'sl', label: 'Stop (pips, 0 = aucun)', default: sl, min: 0, max: 5000, step: 1 },
  { key: 'one', label: 'Trades ouverts en même temps (0 = sans limite, 1 = un à la fois)', default: 1, min: 0, max: 100, step: 1 },
  { key: 'cost', label: 'Frais par trade (pips)', default: 2.6, min: 0, max: 100, step: 0.1 },
  onOff('inv', 'Trade inverse : chaque trade est pris dans le sens OPPOSÉ au signal (objectif et stop de figure échangés)', 0),
]

/** trade inverse : achat ↔ vente ; l'objectif proposé par l'outil devient le stop et inversement */
function invertSignal(r: RawSignal, short: string): RawSignal {
  return { ...r, side: r.side === 'up' ? 'down' : 'up', target: r.stop, stop: r.target, label: `${r.label ?? short} ⇄`,
           detail: `trade inverse (signal d’origine : ${r.side === 'up' ? 'achat' : 'vente'}) · ${r.detail}` }
}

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

// ---- figures (détection commune avec l'indicateur « Figures (tracé) », voir figures.ts) -------------------
function figures(b: Candle[], p: Record<string, number>): RawSignal[] {
  return detectFigures(b, p).map((f) => ({ i: f.j, side: f.side, label: f.label, target: f.target, stop: f.stop, detail: f.detail }))
}

// ---- RSI / Bollinger ----------------------------------------------------------------------------------
function rsiBol(b: Candle[], p: Record<string, number>): RawSignal[] {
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
}

// ---- hedging -----------------------------------------------------------------------------------------
/**
 * Cycle de hedging, bougie par bougie (sur bougies clôturées). Dans une bougie : d'abord les niveaux des trades déjà
 * ouverts (si le niveau du hedge ET l'objectif d'un trade sont touchés dans la même bougie, on compte le hedge, pas
 * l'objectif : hypothèse prudente) ; les trades ouverts pendant la bougie ne sont examinés qu'à la suivante. Puis
 * la perte max, au pire extrême de la bougie, et l'objectif du cycle, à la clôture. Entrée d'un cycle à la clôture
 * de la bougie du signal RSI / Bollinger.
 */
/** filtres d'entrée d'un outil qui gère ses trades : suppresseurs de biais et money management (au démarrage d'un cycle) */
export interface EntryFilters {
  supp: ((i: number, side: 'up' | 'down') => string | null) | null
  gate: ReturnType<typeof moneyGate>
}

function hedging(b: Candle[], p: Record<string, number>, pip: number, f?: EntryFilters): ToolSignal[] {
  const symbol = aiContext().symbol
  const fees = { ...DERIV_FEES, commission_value: p.comm }
  const sig = rsiBol(b, p)
  const steps = b.slice(0, 6).map((x, i, a) => (i ? x.time - a[i - 1].time : Infinity))
  const tf = Math.min(...steps) || 60
  type T = { s: ToolSignal; dir: number; lot: number; tp: number; lvl: number; hedged: boolean; at: number }
  const atStop = p.hedgeOn !== 1, atOpen = p.hedgeOn >= 1      // 0 = au niveau du stop, 1 = à l'ouverture, 2 = les deux

  /**
   * Un cycle complet à partir du signal de la bougie i0 (entrée à sa clôture), avec le solde `start` :
   * ses trades, la bougie où il se ferme (Infinity s'il est encore ouvert) et le solde à la fin.
   */
  const runCycle = (i0: number, side: 'up' | 'down', detail: string, start: number, cycle: number) => {
    const out: ToolSignal[] = []
    let balance = start, open: T[] = [], count = 0
    const money = (t: T, price: number) => { const c = tradeCalc(symbol, t.s.price, price, p.lot * t.lot, fees); return t.dir > 0 ? c.netBuy : c.netSell }
    const float = (price: number) => open.reduce((a, t) => a + money(t, price), 0)
    /** ouvre un trade ; `auto` = contrepartie ouverte automatiquement (elle n'en ouvre pas d'autre à son tour) */
    const add = (i: number, dir: number, price: number, lot: number, label: string, det: string, auto = false) => {
      if (count >= p.maxTrades) return
      count++
      const lvl = price - dir * p.sl * pip
      const s: ToolSignal = { time: b[i].time, side: dir > 0 ? 'up' : 'down', price, label, detail: `Cycle ${cycle} · ${det}`, lot,
                              tp: price + dir * p.tp * pip, ...(atStop ? { sl: lvl } : {}) }
      out.push(s)
      open.push({ s, dir, lot, tp: s.tp!, lvl, hedged: !atStop, at: i })
      // hedge « à l'ouverture » : la position contraire s'ouvre tout de suite, au même prix
      if (atOpen && !auto) add(i, -dir, price, Math.round(lot * p.mult * 1000) / 1000, 'Hedge', `hedge à l'ouverture ${dir > 0 ? "de l'achat" : 'de la vente'} à ${px(price)}`, true)
    }
    const close = (t: T, i: number, price: number, kind: 'tp' | 'close') => {
      t.s.exit = { time: b[i].time, price, pips: (t.dir * (price - t.s.price)) / pip, kind }
      balance += money(t, price)
    }
    add(i0, side === 'up' ? 1 : -1, b[i0].close, 1, 'Entrée', `entrée RSI/BOL (${detail})`)
    for (let i = i0 + 1; i < b.length; i++) {
      const x = b[i]
      for (const t of [...open]) {
        if (t.at >= i) continue
        const lvlHit = !t.hedged && (t.dir > 0 ? x.low <= t.lvl : x.high >= t.lvl)
        const tpHit = t.dir > 0 ? x.high >= t.tp : x.low <= t.tp
        if (lvlHit) {                                   // hedge : le trade reste ouvert, un trade opposé s'ouvre au niveau
          t.hedged = true
          add(i, -t.dir, t.lvl, Math.round(t.lot * p.mult * 1000) / 1000, 'Hedge', `hedge au stop ${t.s.side === 'up' ? "de l'achat" : 'de la vente'} à ${px(t.s.price)}`, true)
        } else if (tpHit) {                             // objectif : clôturé, nouveau trade dans le même sens
          close(t, i, t.tp, 'tp')
          open = open.filter((y) => y !== t)
          add(i, t.dir, t.tp, t.lot, 'Relance', `relance après l'objectif à ${px(t.tp)}`)
        }
      }
      // perte max (au pire extrême de la bougie), puis objectif du cycle (à la clôture)
      const worstPx = float(x.high) < float(x.low) ? x.high : x.low
      const worst = balance + float(worstPx)
      const stop = (p.maxLoss > 0 && worst <= start * (1 - p.maxLoss / 100)) || worst <= 0
      if (stop || balance + float(x.close) >= start * (1 + p.target / 100)) {
        const price = stop ? worstPx : x.close
        for (const t of open) close(t, i, price, 'close')
        return { out, end: i, balance }
      }
    }
    for (const t of open) t.s.open = true
    return { out, end: Infinity, balance }
  }

  const res: ToolSignal[] = []
  let balance = p.solde, busy = -1, shadow = -1, cycle = 0
  for (const r of sig) {
    const i = r.i
    if (i <= busy || balance <= 0) continue          // un cycle à la fois ; pas d'entrée sur la bougie de fermeture
    const why = f?.supp?.(i, r.side) ?? f?.gate?.check(b[i].time, b[i].time + tf) ?? null
    if (why) {
      // entrée refusée : le cycle qu'elle aurait lancé est simulé à part (sans toucher au solde), un à la fois
      if (i <= shadow) continue
      const c = runCycle(i, r.side, r.detail, balance, 0)
      for (const x of c.out) { x.blocked = why; x.detail = x.detail.replace(/^Cycle 0/, 'Cycle non pris') }
      res.push(...c.out); shadow = c.end
      continue
    }
    const c = runCycle(i, r.side, r.detail, balance, ++cycle)
    for (const x of c.out) f?.gate?.take(b[i].time + tf, x, cycle)
    res.push(...c.out); balance = c.balance; busy = c.end
  }
  return res.sort((a, c) => a.time - c.time)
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
    detect: (b, p) => rsiBol(b, p),
  },
  {
    id: 'hedging', name: 'Hedging (RSI / Bollinger)', short: 'Hedge',
    description: 'Entrée sur un signal RSI / Bollinger. Hedge-on « au niveau du stop » : si le prix atteint le niveau du stop d\'un trade, '
      + 'ce trade reste ouvert et un trade de sens opposé s\'ouvre à ce niveau (hedge), avec le lot × multiplicateur ; et ainsi de suite. '
      + 'Hedge-on « à l\'ouverture » : chaque trade ouvert (entrée, relance) ouvre aussitôt la position contraire au même prix ; '
      + '« les deux » combine les deux règles. '
      + 'Quand un trade touche son objectif, il est clôturé et un nouveau trade s\'ouvre dans le même sens, au même lot. '
      + 'Tout est fermé quand le solde + le latent atteint +objectif % du solde au début du cycle (ou −perte max %). '
      + 'Puis on attend le signal suivant. Les montants utilisent le solde, le lot et la commission (dans le backtest : ceux du backtest).',
    params: [
      { key: 'rsi', label: 'RSI : période', default: 14, min: 2, max: 200 },
      { key: 'buy', label: 'RSI : achat sous', default: 40, min: 0, max: 100 },
      { key: 'sell', label: 'RSI : vente au-dessus de', default: 70, min: 0, max: 100 },
      { key: 'bb', label: 'Bollinger : période', default: 20, min: 2, max: 500 },
      { key: 'k', label: 'Bollinger : écarts-types', default: 2, min: 0.5, max: 5, step: 0.1 },
      { key: 'tp', label: 'Objectif de chaque trade (pips)', default: 20, min: 1, max: 5000, step: 1 },
      { key: 'sl', label: 'Niveau du hedge (pips contre le trade)', default: 20, min: 1, max: 5000, step: 1 },
      { key: 'target', label: 'Fermer tout à +% du solde (début du cycle)', default: 1, min: 0.01, max: 1000, step: 0.1 },
      { key: 'maxLoss', label: 'Perte max du cycle (%, 0 = aucune)', default: 10, min: 0, max: 100, step: 0.5 },
      { key: 'hedgeOn', label: 'Hedge-on : quand ouvrir le hedge', default: 0, min: 0, max: 2, options: ['Au niveau du stop', "À l'ouverture du trade", 'Les deux'] },
      { key: 'mult', label: 'Multiplicateur de lot des hedges', default: 1, min: 0.1, max: 5, step: 0.1 },
      { key: 'maxTrades', label: 'Trades max par cycle', default: 20, min: 1, max: 500, step: 1 },
      { key: 'solde', label: 'Solde de départ ($)', default: 1000, min: 1, max: 10_000_000, step: 1 },
      { key: 'lot', label: 'Lot de base', default: 0.1, min: 0.001, max: 1000, step: 0.01 },
      { key: 'comm', label: 'Commission aller-retour (% du nominal)', default: 0.024, min: 0, max: 5, step: 0.001 },
      { key: 'cost', label: 'Frais par trade (pips, bilan en pips)', default: 2.6, min: 0, max: 100, step: 0.1 },
    ],
    color: { up: '#26c6da', down: '#ffa726' },
    note: 'Le hedging ne crée pas d\'avantage : il transforme beaucoup de petits gains en rares grosses pertes. Regardez le pire repli, pas seulement le % gagnant.',
    detect: (b, p) => rsiBol(b, p),
    simulate: (b, p, pip, f) => hedging(b, p, pip, f),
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
    description: 'Figures de retournement (double sommet / creux, épaule-tête-épaule et inversée, biseaux, diamant) et de '
      + 'continuation (triangles, rectangles, drapeaux / fanions, tasse avec anse), signalées à la CASSURE (clôture au-delà '
      + 'de la ligne de cou ou du bord). Option : objectif = hauteur de la figure reportée, stop = au-delà de la figure. '
      + 'L’indicateur « Figures chartistes (tracé) » les dessine.',
    params: [
      ...figureParams(),
      onOff('figTp', 'Objectif = hauteur de la figure'),
      onOff('figSl', 'Stop = au-delà de la figure'),
      ...exitParams(0, 0),
    ],
    color: { up: '#42a5f5', down: '#ffa726' },
    note: 'Évalué sur un an (3 paires, H4, 48 h) avec les doubles et les triangles seulement : légèrement positif (+0,4 ATR) mais dans la marge d\'erreur. Les autres figures ne sont pas encore évaluées.',
    detect: (b, p) => figures(b, p),
  },
]


// ---- IA : le réseau de neurones de l'indicateur « IA : direction du marché » (même calcul, partagé) ------------
function aiSignals(b: Candle[], p: Record<string, number>): RawSignal[] {
  const q = aiParamsOf(p), r = aiResult(b, q), out: RawSignal[] = []
  if (!r) return out
  const hi = q.seuil / 100, lo = 1 - hi
  let prev: number | null = null
  for (let i = 0; i < b.length && i < r.prob.length; i++) {
    const v = r.prob[i]
    if (v == null) { prev = null; continue }
    // signal à l'ENTRÉE dans la zone confiante (pas à chaque bougie tant qu'elle y reste)
    if (v >= hi && (prev == null || prev < hi)) out.push({ i, side: 'up', detail: `IA ${aiModelName(q)} : ${fr(100 * v, 1)} % de chances de hausse dans ${q.h} bougies` })
    else if (v <= lo && (prev == null || prev > lo)) out.push({ i, side: 'down', detail: `IA ${aiModelName(q)} : ${fr(100 * (1 - v), 1)} % de chances de baisse dans ${q.h} bougies` })
    prev = v
  }
  return out
}
SIGNAL_TOOLS.push({
  id: 'ia', name: 'IA : direction du marché', short: 'IA',
  description: 'Flèche quand la probabilité donnée par le réseau de neurones (voir l’indicateur « IA : direction du marché ») '
    + 'passe au-dessus du seuil (hausse) ou en dessous de 100 − seuil (baisse). Le réseau est appris sur l’historique chargé, '
    + 'sans voir le futur. À utiliser comme un avis parmi d’autres.',
  params: [...aiParamDefs(), ...exitParams(0, 0)],
  color: { up: '#b388ff', down: '#ff80ab' },
  note: 'Nos essais (déc. 2026, 1 an, 3 paires, M15 à H4) : 49 à 53 % de bonnes directions sur données jamais vues, '
    + 'c\'est-à-dire proche du hasard. Regardez la justesse affichée par l\'indicateur sur votre graphique avant de vous y fier.',
  detect: (b, p) => aiSignals(b, p),
})


// ---- IA : retournement (objectif avant stop) -----------------------------------------------------------------
// Le moteur apprend directement : « le prix gagnera-t-il `pips` pips avant d'en perdre autant, dans les h bougies ? »
// (task = 2). Probabilité de hausse p (+pips avant −pips) ; de baisse 1 − p (−pips avant +pips).
function aiReversal(b: Candle[], p: Record<string, number>, pip: number): RawSignal[] {
  const base = aiParamsOf(p)
  const q = { ...base, source: 0, task: 2, pips: p.pips }
  const r = aiResult(b, q), out: RawSignal[] = []
  if (!r) return out
  // seuil libre (1 à 99 %) : achat si P(+pips d'abord) ≥ seuil, vente si P(−pips d'abord) ≥ seuil ; sous 50 %, les
  // deux peuvent être vrais en même temps : on garde alors le côté le plus probable
  const s = p.seuil / 100
  let prev: 'up' | 'down' | null = null
  for (let i = 0; i < b.length && i < r.prob.length; i++) {
    const v = r.prob[i]
    if (v == null) { prev = null; continue }
    const upOk = v >= s, dnOk = 1 - v >= s
    const side: 'up' | 'down' | null = upOk && dnOk ? (v >= 0.5 ? 'up' : 'down') : upOk ? 'up' : dnOk ? 'down' : null
    const back = i >= p.rb ? b[i].close - b[i - p.rb].close : null
    const mv = back == null ? '' : ` · avant : ${back > 0 ? '+' : '−'}${fr(Math.abs(back) / pip, 1)} pips sur ${p.rb} bougies`
    // à l'ENTRÉE dans la zone (ou quand le côté le plus probable change) ; « retournements seulement » : contre le
    // mouvement des rb dernières bougies
    if (side && side !== prev) {
      if (side === 'up' && (!p.rev || (back != null && back < 0)))
        out.push({ i, side: 'up', label: 'Retournement ↑', detail: `IA ${aiModelName(q)} : ${fr(100 * v, 1)} % de chances de +${p.pips} pips avant −${p.pips} (≤ ${p.h} bougies)${mv}` })
      else if (side === 'down' && (!p.rev || (back != null && back > 0)))
        out.push({ i, side: 'down', label: 'Retournement ↓', detail: `IA ${aiModelName(q)} : ${fr(100 * (1 - v), 1)} % de chances de −${p.pips} pips avant +${p.pips} (≤ ${p.h} bougies)${mv}` })
    }
    prev = side
  }
  return out
}
SIGNAL_TOOLS.push({
  id: 'ia-rev', name: 'IA : retournement (objectif avant stop)', short: 'IA retournement',
  description: 'Le réseau de neurones (au choix : logistique, dense, CNN, LSTM) estime, à chaque bougie clôturée, la probabilité '
    + 'que le prix GAGNE le nombre de pips choisi avant d’en perdre autant, dans le délai choisi. Flèche quand cette probabilité '
    + 'passe au-dessus du seuil d’affichage (achat) ou quand celle de la baisse le dépasse (vente). Option « retournements seulement » : '
    + 'uniquement contre le mouvement des dernières bougies (achat après une baisse, vente après une hausse). Appris par le moteur '
    + 'sans voir le futur ; mettre l’objectif et le stop du bilan égaux au mouvement visé pour mesurer exactement ce qu’annonce l’outil.',
  params: [
    { key: 'pips', label: 'Mouvement visé (pips gagnés au minimum)', default: 15, min: 1, max: 1000, step: 1 },
    { key: 'h', label: 'Délai maximum pour l’atteindre (bougies)', default: 48, min: 2, max: 100, step: 1 },
    { key: 'seuil', label: 'Seuil d’affichage (%) : probabilité minimum pour dessiner (sous 50 %, le côté le plus probable)', default: 60, min: 1, max: 99, step: 1 },
    { key: 'rev', label: 'Retournements seulement (1 = oui)', default: 1, min: 0, max: 1, step: 1 },
    { key: 'rb', label: 'Mouvement précédent mesuré sur N bougies', default: 12, min: 2, max: 200, step: 1 },
    ...aiServerParamDefs().filter((x) => !['h', 'seuil'].includes(x.key)),
    ...exitParams(15, 15),
  ],
  color: { up: '#00e676', down: '#ff1744' },
  note: 'Outil nouveau (déc. 2026) : regardez le bilan des trades sur votre graphique (objectif = stop = mouvement visé ; '
    + 'au-dessus de 50 % de gagnants avant frais, 63 % après la commission Deriv).',
  detect: (b, p, pip) => aiReversal(b, p, pip),
})


// ---- IA de direction sur une grande UT (H4 par défaut) + signaux RSI/BOL, Bougies, Figures sur l'UT du graphique ------
// Ne garde que les signaux de l'UT du graphique (ex. M5) qui vont dans le sens d'une direction IA FORTE sur la grande UT :
// probabilité de hausse ≥ seuil (achats seulement) ou ≤ 100 − seuil (ventes seulement), lue sur la dernière bougie de la
// grande UT CLÔTURÉE au moment où la bougie du signal se clôture (aucune donnée future).
const BIG_TFS = [3600, 14400, 86400], BIG_NAMES = ['H1', 'H4', 'D1']
const SUB_TOOLS: [string, string][] = [['useRsi', 'rsi-bol'], ['useBougies', 'bougies'], ['useFig', 'figures']]
function aiTrend(b: Candle[], p: Record<string, number>, pip: number): RawSignal[] {
  if (b.length < 3) return []
  const big = BIG_TFS[Math.round(p.iatf)] ?? 14400, bigName = BIG_NAMES[Math.round(p.iatf)] ?? 'H4'
  const steps = b.slice(-6).map((x, i, a) => (i ? x.time - a[i - 1].time : Infinity))
  const tf = Math.min(...steps) || 60
  const q = { ...aiParamsOf(p), source: 0 }
  const s = aiServerSeries(aiContext().symbol, big, q, b[0].time - 2 * big)
  if (!s || !s.times.length) return []
  const hi = p.seuil / 100, lo = 1 - hi
  const raw: (RawSignal & { src: string })[] = []
  for (const [k, id] of SUB_TOOLS) {
    if (!p[k]) continue
    const d = SIGNAL_TOOLS.find((x) => x.id === id)!
    for (const r of d.detect(b, p, pip)) raw.push({ ...r, src: d.short })
  }
  raw.sort((x, y) => x.i - y.i)
  const out: RawSignal[] = [], seen = new Set<string>()
  for (const r of raw) {
    // dernière bougie de la grande UT clôturée à la clôture de la bougie du signal
    const close = b[r.i].time + tf
    let a = 0, z = s.times.length - 1, k = -1
    while (a <= z) { const m = (a + z) >> 1; if (s.times[m] + big <= close) { k = m; a = m + 1 } else z = m - 1 }
    if (k < 0) continue
    const v = s.preds.get(s.times[k])!
    const strong = v >= hi ? 'up' : v <= lo ? 'down' : null
    if (strong !== r.side) continue
    const key = `${r.i}|${r.side}`
    if (seen.has(key)) continue                     // plusieurs outils sur la même bougie : un seul signal
    seen.add(key)
    out.push({ i: r.i, side: r.side, label: `${r.label ?? r.src} · ${bigName}`,
               detail: `${r.src} : ${r.detail} · IA ${bigName} ${aiModelName(q)} : ${fr(100 * (r.side === 'up' ? v : 1 - v), 1)} % de ${r.side === 'up' ? 'hausse' : 'baisse'} dans ${p.h} bougies ${bigName}` })
  }
  return out
}
{
  const seenKeys = new Set<string>()
  const uniq = (l: IndicatorParam[]) => l.filter((x) => (seenKeys.has(x.key) ? false : (seenKeys.add(x.key), true)))
  const sub = (id: string) => SIGNAL_TOOLS.find((x) => x.id === id)!.params.filter((x) => !['tp', 'sl', 'one', 'cost', 'figTp', 'figSl', 'inv'].includes(x.key))
  SIGNAL_TOOLS.push({
    id: 'ia-trend', name: 'IA grande UT + signaux (RSI/BOL, Bougies, Figures)', short: 'IA H4 + signaux',
    description: 'Une IA de direction calculée sur une grande unité de temps (H4 par défaut) donne le sens fort ; seuls les signaux '
      + 'RSI/BOL, Bougies et Figures de l’unité de temps du graphique (ex. M5) qui vont DANS CE SENS sont dessinés : achats '
      + 'quand la probabilité de hausse H4 est au-dessus du seuil, ventes quand elle est en dessous de 100 − seuil. La probabilité '
      + 'H4 utilisée est celle de la dernière bougie H4 clôturée (aucune donnée future). Calcul IA par le moteur (serveur).',
    params: uniq([
      { key: 'iatf', label: 'UT de l’IA de direction', default: 1, min: 0, max: 2, step: 1, options: BIG_NAMES },
      { key: 'seuil', label: 'Direction forte : probabilité minimum (%)', default: 55, min: 50, max: 99, step: 1 },
      onOff('useRsi', 'Signaux RSI/BOL'), onOff('useBougies', 'Signaux Bougies'), onOff('useFig', 'Signaux Figures'),
      ...aiServerParamDefs().filter((x) => x.key !== 'seuil').map((x) => (x.key === 'h' ? { ...x, label: 'IA : horizon (bougies de la grande UT)' } : x)),
      ...sub('rsi-bol'), ...sub('bougies'), ...sub('figures'),
      ...exitParams(10, 20),
    ]),
    color: { up: '#29b6f6', down: '#ff7043' },
    note: 'Outil nouveau (déc. 2026), non évalué : regardez le bilan. L’IA H4 par défaut (Dense 16) dépasse rarement 55 % : '
      + 'baissez le seuil (ex. 52 %) ou changez de réseau / horizon pour avoir des signaux.',
    detect: (b, p, pip) => aiTrend(b, p, pip),
  })
}


// ---- Signal de l'UT supérieure (Figure / Bougie) confirmé par un signal de l'UT du graphique ----------------------
// Sur l'UT supérieure (H1 ou H4), le DERNIER signal Figures / Bougies clôturé donne le sens recherché (repère carré sur
// le graphique, à la clôture de la bougie supérieure). Sur l'UT du graphique (M1, M5, M15…), un signal RSI/BOL, Figures
// ou Bougies dans ce même sens est tracé. Aucune donnée future : le signal supérieur n'est utilisé qu'après la clôture
// de sa bougie.
const UP_TFS = [3600, 14400], UP_NAMES = ['H1', 'H4']
function confirmTool(b: Candle[], p: Record<string, number>, pip: number): RawSignal[] {
  if (b.length < 3) return []
  const big = UP_TFS[Math.round(p.uptf)] ?? 14400, bigName = UP_NAMES[Math.round(p.uptf)] ?? 'H4'
  const steps = b.slice(-6).map((x, i, a) => (i ? x.time - a[i - 1].time : Infinity))
  const tf = Math.min(...steps) || 60
  if (tf >= big) return []                          // l'UT du graphique doit être plus petite
  const hb = closedCandles(aiContext().symbol, big, b[0].time - 60 * big)
  if (!hb || hb.length < 30) return []
  // signaux de l'UT supérieure (connus à la clôture de leur bougie)
  const ups: { known: number; side: 'up' | 'down'; label: string; detail: string }[] = []
  const bigTools: [string, string][] = [['upFig', 'figures'], ['upBougies', 'bougies']]
  for (const [k, id] of bigTools) {
    if (!p[k]) continue
    const d = SIGNAL_TOOLS.find((x) => x.id === id)!
    for (const r of d.detect(hb, p, pip)) ups.push({ known: hb[r.i].time + big, side: r.side, label: `${r.label ?? d.short} ${bigName}`, detail: r.detail })
  }
  ups.sort((x, y) => x.known - y.known)
  if (!ups.length) return []
  // signaux de l'UT du graphique
  const raw: (RawSignal & { src: string })[] = []
  for (const [k, id] of SUB_TOOLS) {
    if (!p[k]) continue
    const d = SIGNAL_TOOLS.find((x) => x.id === id)!
    for (const r of d.detect(b, p, pip)) raw.push({ ...r, src: d.short })
  }
  raw.sort((x, y) => x.i - y.i)
  const out: RawSignal[] = []
  // repères : chaque signal supérieur, sur la 1re bougie du graphique qui commence à sa clôture
  for (const u of ups) {
    if (u.known < b[0].time || u.known > b[b.length - 1].time) continue
    let a = 0, z = b.length - 1
    while (a < z) { const m = (a + z) >> 1; if (b[m].time >= u.known) z = m; else a = m + 1 }
    out.push({ i: a, side: u.side, mark: true, label: `🎯 ${u.label}`, detail: `Signal recherché (${bigName}) : ${u.detail}` })
  }
  const seen = new Set<string>()
  const life = p.life > 0 ? p.life * big : Infinity
  for (const r of raw) {
    const close = b[r.i].time + tf
    let a = 0, z = ups.length - 1, k = -1
    while (a <= z) { const m = (a + z) >> 1; if (ups[m].known <= close) { k = m; a = m + 1 } else z = m - 1 }
    if (k < 0) continue
    const u = ups[k]
    if (u.side !== r.side || close - u.known > life) continue
    const key = `${r.i}|${r.side}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ i: r.i, side: r.side, label: `${r.label ?? r.src} ✓ ${bigName}`,
               detail: `${r.src} : ${r.detail} · dans le sens du dernier signal ${bigName} : ${u.label} (${u.detail})` })
  }
  return out.sort((x, y) => x.i - y.i)
}
{
  const seenKeys = new Set<string>()
  const uniq = (l: IndicatorParam[]) => l.filter((x) => (seenKeys.has(x.key) ? false : (seenKeys.add(x.key), true)))
  const sub = (id: string) => SIGNAL_TOOLS.find((x) => x.id === id)!.params.filter((x) => !['tp', 'sl', 'one', 'cost', 'figTp', 'figSl', 'inv'].includes(x.key))
  SIGNAL_TOOLS.push({
    id: 'confirm', name: 'Signal UT supérieure + confirmation (UT du graphique)', short: 'Sup. + confirmation',
    description: 'Sur l’unité de temps supérieure choisie (H1 ou H4), le DERNIER signal Figures ou Bougies (bougie clôturée) donne le '
      + 'sens recherché ; il est marqué d’un repère 🎯 sur le graphique. Sur l’unité de temps du graphique (passez en M1, M5 ou M15), '
      + 'seuls les signaux RSI/BOL, Figures ou Bougies dans ce même sens sont tracés. Option : durée de validité du signal supérieur. '
      + 'Les réglages de chaque outil (RSI, figures, bougies) s’appliquent aux deux unités de temps.',
    params: uniq([
      { key: 'uptf', label: 'UT supérieure', default: 1, min: 0, max: 1, step: 1, options: UP_NAMES },
      onOff('upFig', 'UT supérieure : signaux Figures'), onOff('upBougies', 'UT supérieure : signaux Bougies'),
      { key: 'life', label: 'Validité du signal supérieur (bougies supérieures, 0 = jusqu’au suivant)', default: 0, min: 0, max: 500, step: 1 },
      onOff('useRsi', 'UT du graphique : signaux RSI/BOL'), onOff('useBougies', 'UT du graphique : signaux Bougies'), onOff('useFig', 'UT du graphique : signaux Figures'),
      ...sub('rsi-bol'), ...sub('bougies'), ...sub('figures'),
      ...exitParams(10, 20),
    ]),
    color: { up: '#26c6da', down: '#ffa726' },
    note: 'Outil nouveau (déc. 2026), non évalué : regardez le bilan des trades.',
    detect: (b, p, pip) => confirmTool(b, p, pip),
  })
}

// ---- signaux « de structure » (déc. 2026) : voir structureSignals.ts --------------------------------------------
{
  const NEW = 'Outil nouveau (déc. 2026), non évalué. Comparez avec son mode contrôle et regardez le bilan sur plusieurs paires avant d\u2019y croire.'
  SIGNAL_TOOLS.push(
    {
      id: 'compression', name: 'Compression puis expansion (entrer au début du mouvement)', short: 'Compression',
      description: 'Quand la largeur des bandes de Bollinger est parmi les plus basses des dernières bougies, le marché est comprimé : un '
        + 'mouvement va venir, sans qu\u2019on sache dans quel sens. L\u2019outil mémorise la « boîte » (plus haut / plus bas des dernières '
        + 'bougies) et donne le signal à la première clôture au-delà d\u2019un bord, dans le délai. Entrée à la clôture de la cassure '
        + '(un ordre stop placé au bord entrerait un peu plus tôt). Options : objectif = hauteur de la boîte, stop = bord opposé. '
        + 'Mode contrôle : trade à l\u2019inverse de la cassure.',
      params: [
        { key: 'bb', label: 'Bollinger : période', default: 20, min: 5, max: 200 },
        { key: 'look', label: 'Comparer la largeur aux N dernières bougies', default: 120, min: 20, max: 2000 },
        { key: 'pct', label: 'Compression : largeur dans les X % les plus basses', default: 10, min: 1, max: 50 },
        { key: 'box', label: 'Boîte : nombre de bougies', default: 6, min: 2, max: 100 },
        { key: 'wait', label: 'Délai pour la cassure (bougies)', default: 12, min: 1, max: 200 },
        { key: 'buf', label: 'Marge au-delà du bord (pips)', default: 0, min: 0, max: 500, step: 0.5 },
        { key: 'mode', label: 'Sens du trade', default: 0, min: 0, max: 1, step: 1, options: ['Dans le sens de la cassure', 'Contrôle : à l\u2019inverse'] },
        onOff('figTp', 'Objectif = hauteur de la boîte'),
        onOff('figSl', 'Stop = bord opposé de la boîte'),
        ...exitParams(0, 0),
      ],
      color: { up: '#66bb6a', down: '#ef5350' },
      note: NEW,
      detect: (b, p, pip) => compression(b, p, pip),
    },
    {
      id: 'round', name: 'Niveaux ronds (rejet ou cassure)', short: 'Niveaux ronds',
      description: 'Sur le forex, les ordres se concentrent sur les chiffres ronds (1,1000, 1,1050…) : les prises de bénéfice pile dessus '
        + '(le prix y rebondit plus souvent), les stops juste au-delà (le prix accélère quand le niveau cède) — études de C. Osler, '
        + 'Réserve fédérale de New York. Rejet : la bougie touche le niveau et clôture du côté d\u2019où elle venait → trade à l\u2019opposé '
        + 'du niveau. Cassure : la clôture franchit le niveau d\u2019au moins « dépassement » pips → trade dans le sens de la cassure. '
        + 'Contrôle : un décalage (ex. 23 pips) remplace les niveaux ronds par des niveaux quelconques, qui ne devraient rien donner.',
      params: [
        { key: 'step', label: 'Pas des niveaux (pips ; 50 = 1,1000 / 1,1050… ; 100 = 1,1000 / 1,1100…)', default: 50, min: 1, max: 100000 },
        { key: 'mode', label: 'Signaux', default: 2, min: 0, max: 2, step: 1, options: ['Rejet seulement', 'Cassure seulement', 'Les deux'] },
        { key: 'over', label: 'Cassure : dépassement mini (pips) ; aussi la marge du stop', default: 5, min: 0, max: 1000, step: 0.5 },
        { key: 'offset', label: 'Décalage des niveaux (pips, 0 = vrais niveaux ronds ; autre = contrôle)', default: 0, min: 0, max: 100000 },
        onOff('figTp', 'Rejet : objectif = 1 × la distance au stop'),
        onOff('figSl', 'Stop = juste de l\u2019autre côté du niveau'),
        ...exitParams(0, 0),
      ],
      color: { up: '#29b6f6', down: '#ffca28' },
      note: NEW,
      detect: (b, p, pip) => roundLevels(b, p, pip),
    },
    {
      id: 'shock', name: 'Réaction aux chocs (bougie anormale)', short: 'Chocs',
      description: 'Une bougie anormale (étendue ou corps ≥ k × l\u2019ATR des bougies précédentes) vient souvent d\u2019un flux forcé : '
        + 'annonce, liquidation. Après « attente » bougies, l\u2019outil trade dans le sens du choc (prolongement) ou contre (retour). '
        + 'Les deux modes se comparent l\u2019un à l\u2019autre : si aucun ne gagne, le choc ne dit rien. Peu de signaux : jugez sur plusieurs paires. '
        + 'Option : stop = extrémité de la bougie choc.',
      params: [
        { key: 'k', label: 'Taille du choc (× ATR)', default: 3, min: 1, max: 20, step: 0.5 },
        { key: 'measure', label: 'Mesure', default: 0, min: 0, max: 1, step: 1, options: ['Étendue (haut − bas)', 'Corps (ouverture → clôture)'] },
        { key: 'atr', label: 'ATR : période', default: 14, min: 2, max: 200 },
        { key: 'wait', label: 'Attente avant l\u2019entrée (bougies)', default: 0, min: 0, max: 50 },
        { key: 'mode', label: 'Sens du trade', default: 0, min: 0, max: 1, step: 1, options: ['Dans le sens du choc', 'Contre le choc (retour)'] },
        onOff('figSl', 'Stop = extrémité de la bougie choc', 0),
        ...exitParams(20, 20),
      ],
      color: { up: '#ab47bc', down: '#ff7043' },
      note: NEW,
      detect: (b, p, pip) => shocks(b, p, pip),
    },
  )
}

export const signalToolDef = (id: string) => SIGNAL_TOOLS.find((d) => d.id === id)

export function newSignalTool(id: string): SignalInstance {
  const d = signalToolDef(id)!
  return { uid: `${id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, id,
           params: Object.fromEntries(d.params.map((x) => [x.key, x.default])), visible: true }
}

export function signalToolLabel(s: SignalInstance): string {
  const base = toolLabel(s)
  return s.params.inv ? `${base} · trade inverse` : base
}

function toolLabel(s: SignalInstance): string {
  const d = signalToolDef(s.id)
  if (!d) return s.id
  const q = { ...Object.fromEntries(d.params.map((x) => [x.key, x.default])), ...s.params }
  if (d.id === 'rsi-bol') return `${d.short} (RSI ${q.rsi} <${q.buy} / >${q.sell} · BB ${q.bb}, ${q.k})`
  if (d.id === 'bougies') {
    const on = [q.engulf && 'avalements', q.pin && 'marteaux', q.star && 'étoiles'].filter(Boolean)
    return `${d.short} (${on.length ? on.join(', ') : 'aucun motif'})`
  }
  if (d.id === 'ia') return `${d.short} (${aiModelName(q)} · ↑ ${q.h} bougies · seuil ${q.seuil} %)`
  if (d.id === 'confirm') {
    const up = [q.upFig && 'figures', q.upBougies && 'bougies'].filter(Boolean), lo = [q.useRsi && 'RSI/BOL', q.useBougies && 'bougies', q.useFig && 'figures'].filter(Boolean)
    return `${d.short} (${UP_NAMES[Math.round(q.uptf)] ?? 'H4'} : ${up.join(', ') || 'rien'} → ${lo.join(', ') || 'rien'})`
  }
  if (d.id === 'ia-trend') {
    const on = [q.useRsi && 'RSI/BOL', q.useBougies && 'bougies', q.useFig && 'figures'].filter(Boolean)
    return `${d.short.replace('H4', BIG_NAMES[Math.round(q.iatf)] ?? 'H4')} (${aiModelName(q)} · seuil ${q.seuil} % · ${on.join(', ') || 'aucun signal'})`
  }
  if (d.id === 'ia-rev') return `${d.short} (${aiModelName(q)} · +${q.pips} pips en ≤ ${q.h} bougies · seuil ${q.seuil} %${q.rev ? ' · retournements' : ''})`
  if (d.id === 'figures') {
    const on = [q.double && 'doubles', q.triangle && 'triangles'].filter(Boolean)
    return `${d.short} (${on.length ? on.join(', ') : 'aucune'} · pivots ${q.pivot})`
  }
  return d.short
}

/**
 * Signaux d'un outil sur `bars` (la dernière bougie, en cours de formation, est ignorée) et sortie simulée :
 * objectif / stop en pips suivis sur les bougies suivantes ; si les deux sont touchés dans la même bougie, on compte
 * le stop (prudent). « Trades ouverts en même temps » (N ≥ 1) : un signal reçu alors que N trades sont déjà ouverts
 * est ignoré (N = 1 : un trade à la fois) ; 0 = sans limite.
 */
export function computeSignals(s: SignalInstance, bars: Candle[], pip: number, tf: number): SignalResult | null {
  const d = signalToolDef(s.id)
  if (!d) return null
  const q = { ...Object.fromEntries(d.params.map((x) => [x.key, x.default])), ...s.params }
  const closed = bars.slice(0, -1)
  if (d.simulate) {                                 // l'outil gère ses trades (hedging) : bilan pondéré par le lot
    // filtres au démarrage de chaque cycle ; la perte en % se calcule avec le solde, le lot et la commission de l'outil
    const money = (s.money ?? []).map((r) => (r.kind === 'loss' ? { ...r, params: { ...r.params, solde: q.solde, lot: q.lot, comm: q.comm } } : r))
    const list = d.simulate(closed, q, pip, { supp: suppressorCheck(s.suppressors, closed), gate: moneyGate(money, aiContext().symbol, q.cost, 'cycle') })
    const st: SignalStats = { signals: 0, trades: 0, wins: 0, losses: 0, open: 0, grossPips: 0, netPips: 0,
                              blocked: { signals: 0, trades: 0, wins: 0, grossPips: 0, netPips: 0 } }
    for (const x of list) {
      const w = x.lot ?? 1
      if (x.blocked) {                              // cycle non pris : compté à part (signal = son entrée)
        if (x.label === 'Entrée') st.blocked.signals++
        if (x.exit) { st.blocked.trades++; if (x.exit.pips > 0) st.blocked.wins++; st.blocked.grossPips += x.exit.pips * w; st.blocked.netPips += (x.exit.pips - q.cost) * w }
        continue
      }
      st.signals++
      if (!x.exit) { st.open++; continue }
      st.trades++; if (x.exit.pips > 0) st.wins++; else st.losses++
      st.grossPips += x.exit.pips * w; st.netPips += (x.exit.pips - q.cost) * w
    }
    return { uid: s.uid, label: signalToolLabel(s), tf, bars: closed.length, list, stats: st }
  }
  const raw = d.detect(closed, q, pip).map((r) => (q.inv && !r.mark ? invertSignal(r, d.short) : r))
  const tp = q.tp > 0 ? q.tp * pip : null, sl = q.sl > 0 ? q.sl * pip : null
  const exits = tp != null || sl != null || Boolean(q.figTp) || Boolean(q.figSl)
  const maxOpen = exits && q.one >= 1 ? Math.round(q.one) : Infinity
  // bougie de sortie de chaque trade (Infinity s'il est encore ouvert) : un trade occupe sa place jusqu'à sa bougie de sortie comprise
  const ends: number[] = [], endsBlocked: number[] = []       // trades pris / non pris (comptés à part, sinon ils se chevauchent)
  const full = (e: number[], i: number) => maxOpen < Infinity && e.filter((x) => x >= i).length >= maxOpen
  const list: ToolSignal[] = []
  const st: SignalStats = { signals: 0, trades: 0, wins: 0, losses: 0, open: 0, grossPips: 0, netPips: 0,
                            blocked: { signals: 0, trades: 0, wins: 0, grossPips: 0, netPips: 0 } }
  const check = suppressorCheck(s.suppressors, closed)
  const gate = exits ? moneyGate(s.money, aiContext().symbol, q.cost) : null
  const lo = s.lossOpt?.on && s.lossOpt.dist > 0 && s.lossOpt.pct > 0 ? s.lossOpt : null
  for (const r of raw) {
    if (r.mark) {                                   // repère : affiché, sans trade
      const x = closed[r.i]
      if (x) list.push({ time: x.time, side: r.side, price: x.close, detail: r.detail, label: r.label, mark: true })
      continue
    }
    if (full(ends, r.i)) continue
    const x = closed[r.i], sign = r.side === 'up' ? 1 : -1, entry = x.close
    const sig: ToolSignal = { time: x.time, side: r.side, price: entry, detail: r.detail, label: r.label }
    const why = check?.(r.i, r.side) ?? gate?.check(x.time, x.time + tf) ?? null
    if (why) {
      if (full(endsBlocked, r.i)) continue
      sig.blocked = why
    }
    // niveaux de sortie (prix) : ceux de la figure si demandés et du bon côté, sinon en pips
    const tpPx = q.figTp && r.target != null && sign * (r.target - entry) > 0 ? r.target : tp != null ? entry + sign * tp : null
    const slPx = q.figSl && r.stop != null && sign * (entry - r.stop) > 0 ? r.stop : sl != null ? entry - sign * sl : null
    if (tpPx != null) sig.tp = tpPx
    if (slPx != null) sig.sl = slPx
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
      // loss optimisation : hedges partiels pendant la vie du trade (ses propres sorties ne changent pas)
      const hedges = lo ? lossOptHedges(bars, r.i, sig, lo, pip, sig.exit ? j : -1) : []
      for (const h of hedges) if (sig.blocked) h.blocked = sig.blocked
      if (sig.blocked) {                            // non pris : résultat compté à part, la place reste libre
        st.blocked.signals++
        for (const t of [sig, ...hedges]) {
          if (!t.exit) continue
          const w = t.lot ?? 1
          st.blocked.trades++
          if (t.exit.pips > 0) st.blocked.wins++
          st.blocked.grossPips += t.exit.pips * w
          st.blocked.netPips += (t.exit.pips - q.cost) * w
        }
        if (sig.exit) endsBlocked.push(j); else { sig.open = true; endsBlocked.push(Infinity) }
      } else {
        for (const t of [sig, ...hedges]) {
          gate?.take(x.time + tf, t, x.time)
          if (!t.exit) { st.open++; continue }
          const w = t.lot ?? 1
          st.trades++
          if (t.exit.pips > 0) st.wins++; else st.losses++
          st.grossPips += t.exit.pips * w
          st.netPips += (t.exit.pips - q.cost) * w
        }
        if (sig.exit) ends.push(j); else { sig.open = true; ends.push(Infinity) }
      }
      list.push(...hedges)
    }
    else if (sig.blocked) st.blocked.signals++
    list.push(sig)
  }
  list.sort((a, c) => a.time - c.time)
  st.signals = list.filter((x) => !x.mark && !x.blocked && x.of == null).length
  return { uid: s.uid, label: signalToolLabel(s), tf, bars: closed.length, list, stats: st }
}

/**
 * Résultat d'un outil tel qu'on le connaissait à l'heure T (bougie T comprise, clôturée) : sert à la relecture du
 * backtest, où l'outil est calculé une fois sur toute la période (il est causal, test « préfixe ») puis coupé.
 */
export function signalsAt(r: SignalResult, T: number, cost: number): SignalResult {
  const list: ToolSignal[] = []
  const st: SignalStats = { signals: 0, trades: 0, wins: 0, losses: 0, open: 0, grossPips: 0, netPips: 0,
                            blocked: { signals: 0, trades: 0, wins: 0, grossPips: 0, netPips: 0 } }
  for (const x of r.list) {
    if (x.time > T) continue
    const y: ToolSignal = x.exit && x.exit.time > T ? { ...x, exit: undefined, open: x.tp != null || x.sl != null } : x
    list.push(y)
    if (y.mark) continue
    if (y.blocked) {
      st.blocked.signals++
      if (y.exit) { st.blocked.trades++; if (y.exit.pips > 0) st.blocked.wins++; st.blocked.grossPips += y.exit.pips; st.blocked.netPips += y.exit.pips - cost }
      continue
    }
    if (y.of == null) st.signals++
    if (y.exit) { const w = y.lot ?? 1; st.trades++; if (y.exit.pips > 0) st.wins++; else st.losses++; st.grossPips += y.exit.pips * w; st.netPips += (y.exit.pips - cost) * w }
    else if (y.open) st.open++
  }
  return { ...r, list, stats: st }
}
