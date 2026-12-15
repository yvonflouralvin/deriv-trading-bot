// Backtest graphique : on choisit l'actif, l'outil de signaux (la « stratégie »), ses réglages, l'unité de temps et
// l'intervalle de dates ; le graphique rejoue l'historique bougie par bougie à la vitesse choisie, avec les entrées,
// les sorties (objectif / stop), la courbe des gains et le bilan qui se mettent à jour pendant la lecture.
// Les signaux sont calculés une seule fois sur tout l'intervalle : chaque outil est causal (test « préfixe »), le
// résultat est donc le même qu'un recalcul à chaque bougie ; la lecture ne montre que ce qui était connu à l'instant.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { SeriesMarker, Time, UTCTimestamp } from 'lightweight-charts'
import type { ChartHandle, ReplayDecor, ReplaySource } from './Chart'
import { api, type BtSession, type Candle, type Timeframe, type WatchItem } from './api'
import { computeSignals, SIGNAL_TOOLS, signalToolDef, signalToolLabel, type SignalInstance, type SignalToolDef, type ToolSignal } from './signals'
import type { IndicatorInstance } from './indicators'
import { AI_READY_EVENT, setAiContext } from './aiClient'
import { DERIV_FEES, isForex, pipSize, tradeCalc, usd } from './instruments'
import { viewUrl } from './sync'
import NumberField from './NumberField'
import SuppressorsEditor from './SuppressorsEditor'
import MoneyEditor from './MoneyEditor'
import LossOptEditor from './LossOptEditor'
import BtAnalysisPanel from './BtAnalysisPanel'
import type { LossOpt } from './lossOpt'
import type { MoneyRule } from './moneyManagement'
import type { Suppressor } from './suppressors'

const t = (s: number) => s as UTCTimestamp
const KEY = 'monitor.backtest'
const SPEEDS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]   // bougies par seconde ; 0 = instantané
const WARMUP = 500                                           // bougies chargées avant le début (indicateurs, figures, IA)
const MAX_BARS = 300_000

interface BtPrefs {
  symbol: string; tf: number; toolId: string; params: Record<string, Record<string, number>>; from: string; to: string; speed: number
  balance: number                 // solde de départ ($)
  lot: number                     // volume de chaque trade (lots)
  tpPts: number; slPts: number    // objectif / stop en points ; 0 = ceux de la stratégie
  commPct: number                 // commission aller-retour en % du nominal ; 0 = valeur Deriv mesurée pour l'actif
  suppressors: Suppressor[]       // suppresseurs de biais de l'outil testé (trades non pris, comptés à part)
  money: MoneyRule[]              // money management de l'outil testé (limites par jour)
  lossOpt?: LossOpt               // loss optimisation de l'outil testé (distance en pips de l'outil)
}
/** commissions Multipliers mesurées sur Deriv (nov. 2026, % du nominal) ; forex par défaut 0,024 % */
const DERIV_COMM: Record<string, number> = { R_75: 0.045, R_100: 0.057, '1HZ100V': 0.051, '1HZ75V': 0.045, frxUSDJPY: 0.031 }
const autoComm = (s: string) => DERIV_COMM[s] ?? DERIV_FEES.commission_value
/** 1 point = 1 pip en forex, 1,0 du prix ailleurs (indices synthétiques, crypto…) */
const pointSize = (s: string) => (isForex(s) ? pipSize(s) : 1)
const day = (d: Date) => d.toISOString().slice(0, 10)
function loadPrefs(symbol: string, tf: number): BtPrefs {
  const now = Date.now()
  const def: BtPrefs = { symbol, tf, toolId: 'rsi-bol', params: {}, from: day(new Date(now - 30 * 86400e3)), to: day(new Date(now)), speed: 20,
                      balance: 1000, lot: 0.1, tpPts: 0, slPts: 0, commPct: 0, suppressors: [], money: [] }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    delete saved.indicators; delete saved.signals         // anciens réglages : remplacés par la boîte à outils du graphique
    return { ...def, ...saved }
  } catch { return def }
}

const fmtDate = (s: number) => new Date(s * 1000).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })
const fmtPx = (v: number) => v.toFixed(v >= 1000 ? 2 : v >= 100 ? 3 : 5)
const sgn = (v: number, d = 1) => `${v > 0 ? '+' : ''}${v.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })}`
const pct = (v: number) => `${(100 * v).toLocaleString('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`
const defaults = (id: string) => Object.fromEntries((signalToolDef(id)?.params ?? []).map((x) => [x.key, x.default]))

/** bougies [from, to[ de l'actif, par pages de 5000 en remontant le temps */
async function loadRange(symbol: string, tf: number, from: number, to: number, onCount: (n: number) => void): Promise<Candle[]> {
  const chunks: Candle[][] = []
  let before = to, total = 0
  for (;;) {
    const got = await api.candles(symbol, tf, before, 5000)
    if (!got.length) break
    chunks.unshift(got); total += got.length; onCount(total)
    if (total > MAX_BARS) throw new Error(`Intervalle trop long pour cette unité de temps (plus de ${MAX_BARS.toLocaleString('fr-FR')} bougies) : réduisez les dates ou prenez une UT plus grande.`)
    if (got[0].time <= from || got.length < 5000) break
    before = got[0].time
  }
  return chunks.flat()
}

interface Run {
  bars: Candle[]; start: number; cur: number; inst: SignalInstance; pip: number; tf: number; symbol: string; key: string
  events: ToolSignal[]            // entrées (et repères) à partir du début, par heure d'entrée
  exits: ToolSignal[]             // trades clôturés, par heure de sortie
  nE: number; nX: number          // combien sont déjà visibles à la bougie en cours
  money: number[]                 // résultat net en $ de chaque trade de `exits` (lot choisi, commission Deriv)
  costPts: number[]               // commission de chaque trade, en points
  balance: number; lot: number; comm: number
  ruin: number | null             // heure où le solde est tombé à zéro (backtest arrêté)
  bExits: ToolSignal[]            // trades NON pris (suppresseurs), clôturés, par heure de sortie
  bMoney: number[]                // ce que chacun aurait rapporté ($, au même lot, commission comprise)
  cfg: BtPrefs                    // réglages de lancement (enregistrés avec la séance)
  savedId: number | null          // séance enregistrée sur le serveur
  capDd: number[]                 // pire repli du capital (latent compris) atteint à chaque bougie depuis le début
  src: ReplaySource               // ce que rejoue le graphique
}

/** « aucune stratégie » : relecture du graphique seule (signaux, indicateurs et dessins de la boîte à outils), sans trade */
const NONE: SignalToolDef = {
  id: 'none', name: 'Aucune (relecture du graphique seule, sans trade)', short: 'Relecture',
  description: 'Le graphique est rejoué bougie par bougie sans stratégie ni trade : ajoutez des indicateurs et des outils de signaux '
    + 'avec la 🧰 boîte à outils pour regarder leurs signaux apparaître et chercher des schémas, sans rien voir de la suite.',
  params: [], color: { up: '#787b86', down: '#787b86' }, note: '', detect: () => [],
}
const toolOf = (id: string) => (id === NONE.id ? NONE : signalToolDef(id))
const runLabel = (s: SignalInstance) => (s.id === NONE.id ? 'Relecture seule (sans stratégie)' : signalToolLabel(s))

/** réglages effectifs d'un backtest (outil, objectif / stop imposés, commission) à partir des préférences */
function derive(cfg: BtPrefs) {
  const d = toolOf(cfg.toolId) ?? SIGNAL_TOOLS[0]
  const q: Record<string, number> = { ...defaults(d.id), ...(cfg.params[d.id] ?? {}) }
  // objectif / stop imposés (points → pips de l'outil) ; 0 = ceux de la stratégie
  const pt = pointSize(cfg.symbol), pip = pipSize(cfg.symbol)
  const qRun: Record<string, number> = { ...q }
  if (cfg.tpPts > 0) { qRun.tp = (cfg.tpPts * pt) / pip; qRun.figTp = 0 }
  if (cfg.slPts > 0) { qRun.sl = (cfg.slPts * pt) / pip; qRun.figSl = 0 }
  const comm0 = cfg.commPct > 0 ? cfg.commPct : autoComm(cfg.symbol)
  // outils qui gèrent leur compte (hedging) : solde, lot et commission du backtest
  if (d.params.some((x) => x.key === 'solde')) { qRun.solde = cfg.balance; qRun.lot = cfg.lot; qRun.comm = comm0 }
  const comm = cfg.commPct > 0 ? cfg.commPct : autoComm(cfg.symbol)
  // money management : la perte en % se calcule avec le solde, le lot et la commission du backtest
  const money = (cfg.money ?? []).map((r) => (r.kind === 'loss' ? { ...r, params: { ...r.params, solde: cfg.balance, lot: cfg.lot, comm } } : r))
  const key = JSON.stringify([cfg.symbol, cfg.tf, d.id, qRun, cfg.from, cfg.to, cfg.balance, cfg.lot, comm, cfg.suppressors ?? [], money, d.simulate ? null : cfg.lossOpt ?? null])
  return { d, q, qRun, pt, pip, comm, key, money }
}

/** bilan d'un backtest à la bougie `cur` (enregistré avec la séance) */
function summarize(r: Run, cur: number, nX: number) {
  const pt = pointSize(r.symbol), toPts = r.pip / pt
  const closed = r.exits.slice(0, Math.max(0, nX)), money = r.money.slice(0, Math.max(0, nX)), costs = r.costPts.slice(0, Math.max(0, nX))
  const wins = closed.filter((x) => x.exit!.pips > 0).length
  const gross = closed.reduce((a, x) => a + x.exit!.pips * toPts * (x.lot ?? 1), 0)
  const net = gross - costs.reduce((a, b) => a + b, 0)
  let peak = r.balance, dd = 0, bal = r.balance
  for (const v of money) { bal += v; peak = Math.max(peak, bal); dd = Math.min(dd, bal - peak) }
  return {
    balance0: r.balance, balance: bal, pct: (100 * (bal - r.balance)) / r.balance, trades: closed.length, wins,
    winRate: closed.length ? wins / closed.length : 0, grossPts: gross, netPts: net, unit: isForex(r.symbol) ? 'pips' : 'points',
    maxDrawdown: dd, maxDrawdownCapital: r.capDd[cur - r.start] ?? 0, ruin: r.ruin, endTime: r.bars[cur].time, complete: cur >= r.bars.length - 1, lot: r.lot, commission: r.comm,
    label: runLabel(r.inst),
    blocked: blockedSummary(r, r.bars[cur].time),
  }
}

/** trades non pris (suppresseurs) clôturés à l'heure T : ce qu'ils auraient donné */
function blockedSummary(r: Run, T: number) {
  const toPts = r.pip / pointSize(r.symbol)
  let n = 0, wins = 0, grossPts = 0, money = 0
  for (const [k, x] of r.bExits.entries()) {
    if (x.exit!.time > T) break
    n++; if (x.exit!.pips > 0) wins++
    grossPts += x.exit!.pips * toPts * (x.lot ?? 1); money += r.bMoney[k]
  }
  const signals = r.events.filter((x) => x.blocked && x.time <= T).length
  return { signals, trades: n, wins, winRate: n ? wins / n : 0, grossPts, money }
}

/** outils du graphique (indicateurs, outils de signaux) : enregistrés avec la séance */
export interface BtTools { indicators: IndicatorInstance[]; signalTools: SignalInstance[] }
/** commandes du reste de l'écran (barre des UT, watchlist) vers le backtest */
export interface BtControl { setSymbol: (s: string) => void; setTf: (tf: number) => void }

interface Props {
  symbol: string; tf: number; timeframes: Timeframe[]
  chartTools: SignalInstance[]                       // outils de signaux du graphique réel (pour en reprendre les réglages)
  tools: (symbol: string) => BtTools                 // outils affichés sur le graphique du backtest
  onTools: (symbol: string, t: BtTools) => void
  chart: { current: ChartHandle | null }
  onReplay: (src: ReplaySource | null) => void
  onControl: (c: BtControl) => void
  onError: (e: unknown) => void
  children: ReactNode                                // le graphique (et la boîte à outils)
}
let replayIds = 0

export default function Backtest(p: Props) {
  const [bt, setBt] = useState<BtPrefs>(() => loadPrefs(p.symbol, p.tf))
  const [anaOpen, setAnaOpen] = useState(false)
  const set = (x: Partial<BtPrefs>) => setBt((prev) => { const n = { ...prev, ...x }; localStorage.setItem(KEY, JSON.stringify(n)); return n })
  const [watch, setWatch] = useState<WatchItem[]>([])
  const [phase, setPhase] = useState<'idle' | 'loading' | 'paused' | 'playing' | 'done'>('idle')
  const [msg, setMsg] = useState('')
  const [snap, setSnap] = useState<{ r: Run; cur: number; nE: number; nX: number } | null>(null)   // ce qu'affiche le bilan
  const run = useRef<Run | null>(null)
  // la barre des unités de temps et la watchlist pilotent le backtest ; changer d'UT pendant la lecture reprend au même instant
  useEffect(() => {
    p.onControl({
      setSymbol: (symbol) => { if (symbol !== bt.symbol) set({ symbol }) },
      setTf: (tf) => {
        if (tf === bt.tf) return
        const r = run.current
        set({ tf })
        if (r && phase !== 'loading') launch({ ...bt, tf }, bt.speed, null, r.bars[r.cur].time + r.tf)   // heure de clôture de la bougie jouée
      },
    })
  })

  const { d, q, qRun, pt, pip, comm, key: settingsKey } = derive(bt)
  const none = d.id === NONE.id
  const [sessions, setSessions] = useState<BtSession[]>([])
  const [saved, setSaved] = useState<{ id: number; at: string } | null>(null)

  const loadSessions = () => api.btSessions().then(setSessions).catch(p.onError)
  useEffect(() => { api.watchlist().then(setWatch).catch(p.onError); loadSessions() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  /** enregistre (ou met à jour) la séance en cours sur le serveur, au point où en est la lecture */
  async function save() {
    const r = run.current
    if (!r) return
    const sum = summarize(r, r.cur, r.nX)
    const toPts = r.pip / pointSize(r.symbol)
    const trades = r.exits.slice(0, Math.max(0, r.nX)).map((x, k) => [x.time, x.side === 'up' ? 1 : -1, x.price, x.exit!.time, x.exit!.price,
      Math.round(x.exit!.pips * toPts * 100) / 100, Math.round(r.money[k] * 100) / 100, x.label ?? ''])
    try {
      if (r.savedId != null) await api.btSessionPatch(r.savedId, { summary: sum, trades })
      else {
        const tfName = p.timeframes.find((x) => x.tf === r.tf)?.label ?? `${r.tf}s`
        const s = await api.btSessionCreate({ name: `${toolOf(r.inst.id)?.short ?? r.inst.id} · ${r.symbol} ${tfName} · ${r.cfg.from} → ${r.cfg.to}`,
          symbol: r.symbol, tf: r.tf, tool: r.inst.id, period_from: r.cfg.from, period_to: r.cfg.to,
          settings: { ...r.cfg, params: { [r.inst.id]: r.cfg.params[r.inst.id] ?? {} }, tools: p.tools(r.symbol) }, summary: sum, trades })
        r.savedId = s.id
      }
      setSaved({ id: r.savedId!, at: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) })
      loadSessions()
    } catch (e) { p.onError(e) }
  }

  // fin de la lecture : la séance est enregistrée automatiquement
  useEffect(() => { if (phase === 'done') save() }, [phase]) // eslint-disable-line react-hooks/exhaustive-deps

  async function reopen(s: BtSession) {
    const st = s.settings as Partial<BtPrefs> & { tools?: BtTools; indicators?: IndicatorInstance[]; signals?: SignalInstance[] }
    const { tools, indicators, signals, ...rest } = st
    const cfg: BtPrefs = { ...bt, ...rest, params: { ...bt.params, ...(rest.params ?? {}) } }
    // indicateurs et outils du graphique enregistrés avec la séance (anciennes séances : listes « affichées »)
    if (tools) p.onTools(cfg.symbol, tools)
    else if (indicators || signals) p.onTools(cfg.symbol, { indicators: indicators ?? [], signalTools: signals ?? [] })
    set(cfg)
    await launch(cfg, 0, s.id)
  }

  async function rename(s: BtSession) {
    const name = window.prompt('Nom de la séance', s.name)
    if (name == null) return
    try { await api.btSessionPatch(s.id, { name: name.slice(0, 200) }); loadSessions() } catch (e) { p.onError(e) }
  }

  async function hide(s: BtSession) {
    if (!window.confirm(`Retirer la séance « ${s.name} » de la liste ?`)) return
    try { await api.btSessionHide(s.id); loadSessions() } catch (e) { p.onError(e) }
  }

  /** décor du graphique à l'heure T (trades de la stratégie testée, solde, trade en cours), recalculé si besoin */
  function makeDecor(r: Run): (T: number) => ReplayDecor {
    let key = '', last: ReplayDecor = { markers: [], segments: [], lines: [] }
    const def = toolOf(r.inst.id) ?? NONE
    const toPts = r.pip / pointSize(r.symbol)
    return (T) => {
      const upto = (l: ToolSignal[], at: (x: ToolSignal) => number) => { const k = l.findIndex((x) => at(x) > T); return k < 0 ? l.length : k }
      const nE = upto(r.events, (x) => x.time), nX = upto(r.exits, (x) => x.exit!.time), nB = upto(r.bExits, (x) => x.exit!.time)
      const open = r.events.slice(0, nE).reverse().find((x) => !x.mark && !x.blocked && (!x.exit || x.exit.time > T) && (x.tp != null || x.sl != null))
      const k = `${nE}|${nX}|${nB}|${open?.time ?? ''}`
      if (k === key) return last
      key = k
      const m: SeriesMarker<Time>[] = []
      for (const x of r.events.slice(0, nE)) {
        const up = x.side === 'up'
        if (x.blocked) {                                  // non pris (suppresseur) : gris
          m.push({ time: t(x.time), position: up ? 'belowBar' : 'aboveBar', shape: up ? 'arrowUp' : 'arrowDown', color: '#787b86', text: `⛔ ${x.label ?? def.short}`, size: 0.8 })
          continue
        }
        m.push({ time: t(x.time), position: up ? 'belowBar' : 'aboveBar', shape: x.mark ? 'square' : up ? 'arrowUp' : 'arrowDown',
                 color: up ? def.color.up : def.color.down, text: x.label ?? def.short })
      }
      for (const x of r.exits.slice(0, nX)) {
        const up = x.side === 'up'
        m.push({ time: t(x.exit!.time), position: up ? 'aboveBar' : 'belowBar', shape: 'circle',
                 color: x.exit!.pips > 0 ? '#26a69a' : '#ef5350', text: sgn(x.exit!.pips * toPts, 0) })
      }
      for (const x of r.bExits.slice(0, nB)) {
        const up = x.side === 'up'
        m.push({ time: t(x.exit!.time), position: up ? 'aboveBar' : 'belowBar', shape: 'circle', color: '#787b86', size: 0.6,
                 text: `(${sgn(x.exit!.pips * toPts, 0)})` })
      }
      const lines: ReplayDecor['lines'] = []
      if (open) {
        lines.push({ price: open.price, color: '#9598a1', title: open.side === 'up' ? 'achat' : 'vente', dotted: true })
        if (open.tp != null) lines.push({ price: open.tp, color: '#26a69a', title: 'objectif' })
        if (open.sl != null) lines.push({ price: open.sl, color: '#ef5350', title: 'stop' })
      }
      last = { markers: m, lines,
               segments: r.exits.slice(0, nX).map((x) => ({ t0: x.time, p0: x.price, t1: x.exit!.time, p1: x.exit!.price, win: x.exit!.pips > 0 })) }
      return last
    }
  }

  /** affiche l'historique jusqu'à la bougie `to` (incluse) sur le graphique */
  function show(to: number, full = false) {
    const r = run.current
    if (!r) return
    to = Math.max(r.start, Math.min(r.bars.length - 1, to))
    r.cur = to; r.src.cur = to
    const T = r.bars[to].time
    let nE = r.events.findIndex((x) => x.time > T); if (nE < 0) nE = r.events.length
    let nX = r.exits.findIndex((x) => x.exit!.time > T); if (nX < 0) nX = r.exits.length
    r.nE = nE; r.nX = nX
    p.chart.current?.replayTo?.(to, full)
    setSnap({ r, cur: r.cur, nE: r.nE, nX: r.nX })
  }


  /** calcule les signaux et les trades sur tout l'intervalle chargé */
  function compute() {
    const r = run.current
    if (!r) return
    setAiContext(r.symbol, r.tf)
    const res = computeSignals(r.inst, r.bars, r.pip, r.tf)
    const t0 = r.bars[r.start].time
    r.events = (res?.list ?? []).filter((x) => x.time >= t0)
    r.exits = r.events.filter((x) => x.exit && !x.mark && !x.blocked).sort((a, b) => a.exit!.time - b.exit!.time)
    r.bExits = r.events.filter((x) => x.exit && x.blocked).sort((a, b) => a.exit!.time - b.exit!.time)
    // argent : chaque trade au lot choisi, commission Deriv ; arrêt si le solde tombe à zéro
    r.money = []; r.costPts = []; r.ruin = null
    const pt = pointSize(r.symbol)
    let bal = r.balance
    for (const [k, x] of r.exits.entries()) {
      const c = tradeCalc(r.symbol, x.price, x.exit!.price, r.lot * (x.lot ?? 1), { ...DERIV_FEES, commission_value: r.comm })
      const m = x.side === 'up' ? c.netBuy : c.netSell
      r.money.push(m); bal += m
      r.costPts.push(c.commission / Math.max(1e-12, (c.pipValue * pt) / r.pip / (x.lot ?? 1)))   // en points × lot de base
      if (bal <= 0) {
        r.ruin = x.exit!.time
        r.exits = r.exits.slice(0, k + 1)
        r.events = r.events.filter((e) => e.time <= r.ruin!)
        r.bExits = r.bExits.filter((e) => e.exit!.time <= r.ruin!)
        break
      }
    }
    r.bMoney = r.bExits.map((x) => {
      const c = tradeCalc(r.symbol, x.price, x.exit!.price, r.lot * (x.lot ?? 1), { ...DERIV_FEES, commission_value: r.comm })
      return x.side === 'up' ? c.netBuy : c.netSell
    })
    // courbes du compte, bougie par bougie : solde réalisé, et capital = solde + latent des trades ouverts (à la clôture)
    const trades = r.events.filter((x) => !x.mark && !x.blocked && (x.tp != null || x.sl != null))
    const capital: number[] = [], balance: number[] = []
    const open = new Set<ToolSignal>()
    let ie = 0, ix = 0, b0 = r.balance, peak = r.balance, dd = 0
    r.capDd = []
    for (let i = r.start; i < r.bars.length; i++) {
      const T = r.bars[i].time, close = r.bars[i].close
      while (ie < trades.length && trades[ie].time <= T) open.add(trades[ie++])
      while (ix < r.exits.length && r.exits[ix].exit!.time <= T) { b0 += r.money[ix]; open.delete(r.exits[ix]); ix++ }
      if (r.ruin != null && T >= r.ruin) open.clear()               // compte à zéro : plus rien d'ouvert
      let lat = 0
      for (const x of open) {
        if (x.exit && x.exit.time <= T) continue
        const c = tradeCalc(r.symbol, x.price, close, r.lot * (x.lot ?? 1), { ...DERIV_FEES, commission_value: r.comm })
        lat += x.side === 'up' ? c.netBuy : c.netSell
      }
      capital.push(b0 + lat); balance.push(b0)
      peak = Math.max(peak, b0 + lat); dd = Math.min(dd, b0 + lat - peak); r.capDd.push(dd)
    }
    // relecture seule : pas de compte, pas de courbe de capital
    r.src.curve = r.inst.id === NONE.id ? undefined : { start: r.start, capital, balance }
    r.nE = r.nX = -1
  }

  // les outils IA reçoivent leurs probabilités plus tard : on recalcule à leur arrivée
  useEffect(() => {
    const on = () => { const r = run.current; if (r) { compute(); r.src.decor = makeDecor(r); show(r.cur, true) } }
    window.addEventListener(AI_READY_EVENT, on)
    return () => window.removeEventListener(AI_READY_EVENT, on)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- lecture ---------------------------------------------------------------------------------------------------
  useEffect(() => {
    if (phase !== 'playing') return
    if (bt.speed === 0) return
    let raf = 0, last = performance.now(), acc = 0
    const step = (now: number) => {
      const r = run.current
      if (!r) return
      acc += ((now - last) / 1000) * bt.speed; last = now
      const n = Math.floor(acc)
      if (n > 0) {
        acc -= n
        const to = Math.min(r.bars.length - 1, r.cur + n)
        show(to)
        if (to >= r.bars.length - 1) { setPhase('done'); return }
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [phase, bt.speed]) // eslint-disable-line react-hooks/exhaustive-deps

  function setSpeed(v: number) {
    set({ speed: v })
    const r = run.current
    if (v === 0 && r && phase === 'playing') { show(r.bars.length - 1); setPhase('done') }
  }

  /** charge et lance un backtest ; `speed` force la vitesse (0 = instantané), `savedId` rattache à une séance existante */
  async function launch(cfg: BtPrefs = bt, speed = cfg.speed, savedId: number | null = null, seekTime: number | null = null) {
    const { d, qRun, comm, key: settingsKey, money } = derive(cfg)
    const fromTs = Date.parse(`${cfg.from}T00:00:00Z`) / 1000, toTs = Date.parse(`${cfg.to}T00:00:00Z`) / 1000 + 86400
    if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || toTs <= fromTs) { setMsg('La date de fin doit être après la date de début.'); return }
    setPhase('loading'); setMsg('Chargement des bougies…')
    try {
      setSaved(null)
      const bars = await loadRange(cfg.symbol, cfg.tf, fromTs - WARMUP * cfg.tf, toTs, (n) => setMsg(`Chargement… ${n.toLocaleString('fr-FR')} bougies`))
      const start = bars.findIndex((b) => b.time >= fromTs)
      if (start < 0) {
        setPhase('idle')
        setMsg(bars.length ? `Aucune bougie dans cet intervalle : l'historique s'arrête le ${fmtDate(bars[bars.length - 1].time)}.` : 'Aucune bougie pour cet actif dans cette unité de temps.')
        return
      }
      const src: ReplaySource = { id: ++replayIds, symbol: cfg.symbol, tf: cfg.tf, bars, cur: start, decor: () => ({ markers: [], segments: [], lines: [] }) }
      const r: Run = { bars, start, cur: start, inst: { uid: 'backtest', id: d.id, params: qRun, visible: true, suppressors: cfg.suppressors ?? [], money, lossOpt: d.simulate ? undefined : cfg.lossOpt }, pip: pipSize(cfg.symbol),
                       tf: cfg.tf, symbol: cfg.symbol, key: settingsKey, events: [], exits: [], nE: -1, nX: -1,
                       money: [], costPts: [], balance: cfg.balance, lot: cfg.lot, comm, ruin: null,
                       bExits: [], bMoney: [], cfg: { ...cfg }, savedId, src, capDd: [] }
      run.current = r
      compute()
      src.decor = makeDecor(r)
      // reprise au même instant (changement d'unité de temps pendant la lecture) : dernière bougie déjà CLÔTURÉE à cet
      // instant dans la nouvelle UT (une bougie H1 en cours dévoilerait la fin de l'heure)
      let at = start
      if (seekTime != null) { const k = bars.findIndex((b) => b.time + cfg.tf > seekTime); at = Math.max(start, (k < 0 ? bars.length : k) - 1) }
      src.cur = at
      p.onReplay(src)                                // le graphique charge la relecture (bougies jusqu'à src.cur)
      show(at)
      const n = bars.length - start
      setMsg(`${n.toLocaleString('fr-FR')} bougies à rejouer, du ${fmtDate(bars[start].time)} au ${fmtDate(bars[bars.length - 1].time)}`
        + (start < 50 ? ` · peu d'historique avant le début (${start} bougies) : les premiers signaux peuvent manquer.` : ''))
      if (seekTime != null) setPhase(at >= bars.length - 1 ? 'done' : 'paused')
      else if (speed === 0) { show(bars.length - 1); setPhase('done') } else setPhase('playing')
    } catch (e) {
      setPhase('idle'); setMsg(e instanceof Error ? e.message : String(e))
    }
  }

  // ---- bilan à la bougie en cours ---------------------------------------------------------------------------------
  const r = snap?.r ?? null
  const cur = snap?.cur ?? 0
  const closed = snap ? snap.r.exits.slice(0, Math.max(0, snap.nX)) : []
  const shown = snap ? snap.r.events.slice(0, Math.max(0, snap.nE)).filter((x) => !x.mark && !x.blocked) : []
  // résultats en points (pips en forex), commission Deriv réelle convertie en points
  const unit = isForex(r?.symbol ?? bt.symbol) ? 'pips' : 'points'
  const toPts = (r?.pip ?? pip) / pt
  const costs = snap ? snap.r.costPts.slice(0, Math.max(0, snap.nX)) : []
  const cost = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0
  const wins = closed.filter((x) => x.exit!.pips > 0).length
  const gross = closed.reduce((s, x) => s + x.exit!.pips * toPts * (x.lot ?? 1), 0)
  const net = gross - costs.reduce((a, b) => a + b, 0)
  let peak = 0, dd = 0, cum = 0
  for (const [k, x] of closed.entries()) { cum += x.exit!.pips * toPts * (x.lot ?? 1) - costs[k]; peak = Math.max(peak, cum); dd = Math.min(dd, cum - peak) }
  const wr = closed.length ? wins / closed.length : 0
  const margin = closed.length ? 1.96 * Math.sqrt((wr * (1 - wr)) / closed.length) : 0
  const money = snap ? snap.r.money.slice(0, Math.max(0, snap.nX)) : []
  const bal0 = r?.balance ?? bt.balance
  const bal = bal0 + money.reduce((a, b) => a + b, 0)
  let mPeak = bal0, mDd = 0, mCum = bal0
  for (const v of money) { mCum += v; mPeak = Math.max(mPeak, mCum); mDd = Math.min(mDd, mCum - mPeak) }
  const ip = r?.inst.params ?? qRun
  const be = !d.simulate && !r?.inst.lossOpt?.on && ip.tp > 0 && ip.sl > 0 && !ip.figTp && !ip.figSl ? { gross: ip.sl / (ip.tp + ip.sl), net: (ip.sl * toPts + cost) / ((ip.tp + ip.sl) * toPts) } : null
  const T = r ? r.bars[cur].time : 0
  const openList = r ? shown.filter((x) => !x.exit || x.exit.time > T).filter((x) => x.tp != null || x.sl != null) : []
  const openNow = openList.length
  const blk = r ? blockedSummary(r, T) : null
  const blkList = r ? r.bExits.filter((x) => x.exit!.time <= T) : []
  // résultat latent des trades en cours, au prix de clôture de la bougie affichée
  const latent = r ? openList.reduce((s, x) => { const c = tradeCalc(r.symbol, x.price, r.bars[cur].close, r.lot * (x.lot ?? 1), { ...DERIV_FEES, commission_value: r.comm }); return s + (x.side === 'up' ? c.netBuy : c.netSell) }, 0) : 0
  const marginNeed = tradeCalc(bt.symbol, r ? r.bars[cur].close : 1, r ? r.bars[cur].close : 1, bt.lot).margin
  const progress = r ? (cur - r.start) / Math.max(1, r.bars.length - 1 - r.start) : 0
  const stale = r != null && r.key !== settingsKey
  const tfLabel = (tf: number) => p.timeframes.find((x) => x.tf === tf)?.label ?? `${tf}s`
  const symbols = watch.some((w) => w.symbol === bt.symbol) ? watch : [{ symbol: bt.symbol, display_name: bt.symbol } as WatchItem, ...watch]

  return (
    <div className="bt">
      <aside className="bt-side">
        <div className="bt-head">
          <strong>🧪 Backtest graphique</strong>
          <a className="muted small" href={viewUrl('tout')}>← graphique réel</a>
        </div>
        <div className="bt-form">
          <label><span>Actif</span>
            <select value={bt.symbol} onChange={(e) => set({ symbol: e.target.value })}>
              {symbols.map((w) => <option key={w.symbol} value={w.symbol}>{w.display_name} ({w.symbol})</option>)}
            </select></label>
          <div className="bt-row">
            <label><span>Unité de temps</span>
              <select value={bt.tf} onChange={(e) => set({ tf: Number(e.target.value) })}>
                {p.timeframes.map((x) => <option key={x.tf} value={x.tf}>{x.label}</option>)}
              </select></label>
            <label><span>Vitesse</span>
              <select value={bt.speed} onChange={(e) => setSpeed(Number(e.target.value))}>
                {SPEEDS.map((v) => <option key={v} value={v}>{v} bougie{v > 1 ? 's' : ''} / s</option>)}
                <option value={0}>Instantané</option>
              </select></label>
          </div>
          <div className="bt-row">
            <label><span>Du</span><input type="date" value={bt.from} onChange={(e) => set({ from: e.target.value })} /></label>
            <label><span>Au (inclus)</span><input type="date" value={bt.to} onChange={(e) => set({ to: e.target.value })} /></label>
          </div>
          {!none && <>
          <div className="bt-row">
            <label><span>Solde de départ ($)</span><NumberField min={1} max={10_000_000} step={1} value={bt.balance} onChange={(v) => { if (v != null) set({ balance: v }) }} /></label>
            <label><span>Lot par trade</span><NumberField min={0.001} max={1000} step={0.01} value={bt.lot} onChange={(v) => { if (v != null) set({ lot: v }) }} /></label>
          </div>
          <div className="bt-row">
            <label><span>Objectif (points, 0 = stratégie)</span><NumberField min={0} max={1_000_000} step={1} value={bt.tpPts} onChange={(v) => { if (v != null) set({ tpPts: v }) }} /></label>
            <label><span>Stop (points, 0 = stratégie)</span><NumberField min={0} max={1_000_000} step={1} value={bt.slPts} onChange={(v) => { if (v != null) set({ slPts: v }) }} /></label>
          </div>
          <label><span>Commission aller-retour (% du nominal, 0 = Deriv pour cet actif : {autoComm(bt.symbol).toLocaleString('fr-FR')} %)</span>
            <NumberField min={0} max={5} step={0.001} value={bt.commPct} onChange={(v) => { if (v != null) set({ commPct: v }) }} /></label>
          <p className="muted small">1 point = {isForex(bt.symbol) ? `1 pip (${pt})` : '1,0 du prix'} sur cet actif.
            Marge d'un trade : ≈ {usd(marginNeed).replace('+', '')} (levier 100) ; commission de {comm.toLocaleString('fr-FR')} % incluse dans le solde.</p>
          </>}
          <label><span>Stratégie (outil de signaux)</span>
            <select value={d.id} onChange={(e) => set({ toolId: e.target.value })}>
              <option value={NONE.id}>{NONE.name}</option>
              {SIGNAL_TOOLS.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select></label>
          {p.chartTools.length > 0 && (
            <label><span>Reprendre les réglages d'un outil du graphique</span>
              <select value="" onChange={(e) => {
                const s = p.chartTools.find((x) => x.uid === e.target.value)
                if (s) set({ toolId: s.id, params: { ...bt.params, [s.id]: { ...s.params } }, suppressors: (s.suppressors ?? []).map((x) => ({ ...x })),
                            money: (s.money ?? []).map((x) => ({ ...x, params: { ...x.params } })), lossOpt: s.lossOpt ? { ...s.lossOpt } : undefined })
              }}>
                <option value="">—</option>
                {p.chartTools.filter((s) => signalToolDef(s.id)).map((s) => <option key={s.uid} value={s.uid}>{signalToolLabel(s)}</option>)}
              </select></label>
          )}
          <p className="muted small">{d.description}</p>
          {!none && <>
          <details>
            <summary className="small">Réglages ({d.params.length})</summary>
            <div className="tb-params">
              {d.params.filter((pr) => !['solde', 'lot', 'comm'].includes(pr.key)).map((pr) => (
                <label key={pr.key} className={pr.options ? 'wide' : undefined}>
                  <span>{pr.label}</span>
                  {pr.options
                    ? <select value={q[pr.key]} onChange={(e) => set({ params: { ...bt.params, [d.id]: { ...q, [pr.key]: Number(e.target.value) } } })}>
                        {pr.options.map((o, k) => <option key={k} value={k}>{o}</option>)}
                      </select>
                    : <NumberField min={pr.min} max={pr.max} step={pr.step ?? 1} value={q[pr.key]}
                                   onChange={(v) => { if (v != null) set({ params: { ...bt.params, [d.id]: { ...q, [pr.key]: v } } }) }} />}
                </label>
              ))}
            </div>
            <button className="small" onClick={() => { const n = { ...bt.params }; delete n[d.id]; set({ params: n }) }}>Réglages par défaut</button>
          </details>
          <details className="bt-attach" open={bt.suppressors.length > 0}>
            <summary className="small">Suppresseurs de biais ({bt.suppressors.filter((x) => x.on).length})</summary>
            <SuppressorsEditor value={bt.suppressors} onChange={(v) => set({ suppressors: v })} />
          </details>
          <details className="bt-attach" open={(bt.money ?? []).length > 0}>
            <summary className="small">Money management ({(bt.money ?? []).filter((x) => x.on).length})</summary>
            <MoneyEditor value={bt.money} onChange={(v) => set({ money: v })} account />
          </details>
          {!d.simulate && (
            <details className="bt-attach" open={!!bt.lossOpt}>
              <summary className="small">Loss optimisation {bt.lossOpt?.on ? '(hedge partiel)' : ''}</summary>
              <LossOptEditor value={bt.lossOpt} onChange={(v) => set({ lossOpt: v })} unit="points" scale={pip / pt} />
            </details>
          )}
          </>}
          <p className="muted small">
            Le graphique de droite est le graphique réel, en relecture : objets de dessin, indicateurs, outils de signaux, zones,
            projections, tendances et news y sont disponibles (barre de gauche et 🧰 boîte à outils). Rien de ce qui suit la bougie
            jouée n'y apparaît. Les dessins et outils du backtest sont rangés à part de ceux du graphique réel.
          </p>
          <button className="primary bt-go" disabled={phase === 'loading'} onClick={() => launch()}>
            {phase === 'loading' ? 'Chargement…' : r ? '▶ Relancer' : none ? '▶ Lancer la relecture' : '▶ Lancer le backtest'}</button>
          {stale && <p className="small warn">Réglages modifiés : relancez pour les appliquer.</p>}
          {msg && <p className="muted small">{msg}</p>}
        </div>

        {r && r.inst.id === NONE.id && (
          <div className="tb-card">
            <strong className="small">Relecture au {fmtDate(T)}</strong>
            <p className="muted small">Aucune stratégie : pas de trade ni de bilan. Les signaux des outils ajoutés avec la 🧰 boîte à outils
              apparaissent au fil de la lecture ; ⏭ +1 avance d'une bougie, la barre de lecture permet de revenir en arrière.</p>
          </div>
        )}
        {r && r.inst.id !== NONE.id && (
          <div className="tb-card">
            <strong className="small">Bilan au {fmtDate(T)}</strong>
            <table className="tb-table bt-stats">
              <tbody>
                <tr><td>Solde de départ</td><td>{usd(bal0).replace('+', '')}</td></tr>
                <tr><td><strong>Solde (trades clôturés)</strong></td><td className={bal >= bal0 ? 'up' : 'down'}><strong>{usd(bal).replace('+', '')}</strong> ({sgn((100 * (bal - bal0)) / bal0, 1)} %)</td></tr>
                {openNow > 0 && <tr><td>Avec le trade en cours (latent)</td><td className={latent >= 0 ? 'up' : 'down'}>{usd(bal + latent).replace('+', '')} ({usd(latent)})</td></tr>}
                <tr><td>Pire repli du solde (réalisé)</td><td className="down">{usd(mDd)}</td></tr>
                <tr><td>Pire repli du capital (latent compris)</td><td className="down">{usd(r?.capDd[cur - r.start] ?? 0)}</td></tr>
                {r?.ruin != null && <tr><td colSpan={2} className="down">Compte à zéro le {fmtDate(r.ruin)} : backtest arrêté.</td></tr>}
                <tr><td>Signaux</td><td>{shown.filter((x) => x.of == null).length}</td></tr>
                <tr><td>Trades clôturés</td><td>{closed.length}{openNow ? ` (+${openNow} en cours)` : ''}</td></tr>
                {closed.some((x) => x.of != null) && <tr><td>dont hedges (loss optimisation)</td><td>{closed.filter((x) => x.of != null).length} · lot {r?.inst.lossOpt?.pct ?? '?'} %</td></tr>}
                <tr><td>Gagnants</td><td>{closed.length ? `${pct(wr)} ± ${pct(margin)}` : '—'}</td></tr>
                {be && <tr><td>Rentable au-dessus de</td><td>{pct(be.gross)} brut · {pct(be.net)} avec frais</td></tr>}
                <tr><td>Lot · objectif · stop</td><td>{r?.lot ?? bt.lot} lot · {ip.tp > 0 ? `${sgn(ip.tp * toPts, 0).replace('+', '')} ${unit}` : ip.figTp ? 'figure' : '—'} · {ip.sl > 0 ? `${sgn(ip.sl * toPts, 0).replace('+', '')} ${unit}` : ip.figSl ? 'figure' : '—'}</td></tr>
                <tr><td>Résultat brut</td><td className={gross >= 0 ? 'up' : 'down'}>{sgn(gross, 0)} {unit}</td></tr>
                <tr><td>Résultat net (commission ≈ {sgn(cost, 1).replace('+', '')} {unit}/trade)</td><td className={net >= 0 ? 'up' : 'down'}>{sgn(net, 0)} {unit}</td></tr>
                {closed.length > 0 && <tr><td>Net par trade</td><td className={net >= 0 ? 'up' : 'down'}>{sgn(net / closed.length, 2)} {unit}</td></tr>}
                <tr><td>Pire repli (net)</td><td className="down">{sgn(dd, 0)} {unit}</td></tr>
              </tbody>
            </table>
            {blk && blk.signals > 0 && (
              <div className="bt-blocked">
                <strong className="small">⛔ Trades non pris (suppresseurs de biais, money management)</strong>
                <table className="tb-table bt-stats">
                  <tbody>
                    <tr><td>Signaux bloqués</td><td>{blk.signals}</td></tr>
                    <tr><td>Clôturés (simulés)</td><td>{blk.trades}{blk.trades ? ` · ${pct(blk.winRate)} gagnants` : ''}</td></tr>
                    <tr><td>Ce qu'ils auraient donné</td><td className={blk.money >= 0 ? 'up' : 'down'}>{usd(blk.money)} · {sgn(blk.grossPts, 0)} {unit} brut</td></tr>
                    <tr><td>Bilan des filtres</td><td className={blk.money <= 0 ? 'up' : 'down'}>{blk.money <= 0 ? `perte évitée : ${usd(-blk.money).replace('+', '')}` : `gain manqué : ${usd(blk.money).replace('+', '')}`}</td></tr>
                  </tbody>
                </table>
                {blkList.length > 0 && (
                  <table className="tb-table trades">
                    <thead><tr><th>Signal</th><th>Sens · raison</th><th>Aurait fait</th></tr></thead>
                    <tbody>
                      {blkList.slice(-30).reverse().map((x, k) => (
                        <tr key={`b-${x.time}-${x.side}-${k}`} title={`${x.blocked}\n${x.detail}`} className="clickable"
                            onClick={() => p.chart.current?.showRange?.(x.time - 60 * r.tf, x.exit!.time + 30 * r.tf)}>
                          <td>{fmtDate(x.time)}</td>
                          <td className="muted bt-why">{x.side === 'up' ? '▲ achat' : '▼ vente'}<div>{(x.blocked ?? '').replace(/^pas d.(achat|e vente) : /, '')}</div></td>
                          <td className={x.exit!.pips > 0 ? 'up' : 'down'}>{x.exit!.kind === 'tp' ? 'objectif' : x.exit!.kind === 'close' ? 'fermeture' : 'stop'} {sgn(x.exit!.pips * toPts, 0)}{x.lot && x.lot !== 1 ? ` ×${x.lot}` : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}
            {r && closed.length > 0 && (
              <details className="bt-attach" open={anaOpen} onToggle={(e) => setAnaOpen((e.target as HTMLDetailsElement).open)}>
                <summary className="small"><strong>📊 Réussites / échecs</strong> <span className="muted">(conditions à l'entrée des gagnants et des perdants)</span></summary>
                {anaOpen && <BtAnalysisPanel bars={r.bars} tf={r.tf} exits={r.exits} money={r.money} count={closed.length}
                                             onSuppressor={(s) => set({ suppressors: [...bt.suppressors, s] })}
                                             onMoney={(m) => set({ money: [...(bt.money ?? []), m] })} />}
              </details>
            )}
            <p className="muted small">
              Simulation : entrée à la clôture de la bougie du signal ; si l'objectif et le stop sont touchés dans la même bougie, le stop compte.
              {closed.length < 300 ? ' Moins de 300 trades : la marge d’erreur est large.' : ''} Comparez toujours à des entrées au hasard. {d.note}
            </p>
            {closed.length > 0 && (
              <table className="tb-table trades">
                <thead><tr><th>Entrée</th><th>Sens</th><th>Prix</th><th>Sortie</th></tr></thead>
                <tbody>
                  {closed.slice(-40).reverse().map((x, k) => (
                    <tr key={`${x.time}-${x.side}-${k}`} title={x.detail} className="clickable"
                        onClick={() => p.chart.current?.showRange?.(x.time - 60 * r.tf, x.exit!.time + 30 * r.tf)}>
                      <td>{fmtDate(x.time)}</td>
                      <td className={x.side === 'up' ? 'up' : 'down'}>{x.side === 'up' ? '▲ achat' : '▼ vente'}{x.label ? <span className="muted"> · {x.label}</span> : null}</td>
                      <td>{fmtPx(x.price)}</td>
                      <td className={x.exit!.pips > 0 ? 'up' : 'down'}>{x.exit!.kind === 'tp' ? 'objectif' : x.exit!.kind === 'close' ? 'fermeture' : 'stop'} {sgn(x.exit!.pips * toPts, 0)}{x.lot && x.lot !== 1 ? ` ×${x.lot}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
        <details className="tb-card bt-sessions" open>
          <summary className="small"><strong>Séances enregistrées ({sessions.length})</strong></summary>
          <p className="muted small">Chaque backtest est enregistré à la fin de la lecture (ou avec 💾). Rouvrir relance la séance avec les mêmes réglages.</p>
          {sessions.length > 0 && (
            <table className="tb-table">
              <thead><tr><th>Séance</th><th>Solde</th><th>Trades</th><th></th></tr></thead>
              <tbody>
                {sessions.map((x) => {
                  const m = x.summary as { balance0?: number; balance?: number; pct?: number; trades?: number; winRate?: number; netPts?: number; unit?: string; complete?: boolean; ruin?: number | null; endTime?: number }
                  return (
                    <tr key={x.id} className={snap?.r.savedId === x.id ? 'on' : undefined}
                        title={`${(x.summary as { label?: string }).label ?? x.tool}\nEnregistrée le ${new Date(x.updated_at).toLocaleString('fr-FR')}${m.complete ? '' : `\nArrêtée au ${m.endTime ? fmtDate(m.endTime) : '?'}`}`}>
                      <td className="bt-sname">
                        <div>{x.name || `Séance ${x.id}`}</div>
                        <div className="muted">{new Date(x.created_at).toLocaleDateString('fr-FR')} · n° {x.id}{m.complete ? '' : ' · partielle'}{m.ruin ? ' · compte à zéro' : ''}</div>
                      </td>
                      <td className={(m.pct ?? 0) >= 0 ? 'up' : 'down'}>{m.balance != null ? usd(m.balance).replace('+', '') : '—'}<div>{m.pct != null ? `${sgn(m.pct, 1)} %` : ''}</div></td>
                      <td>{m.trades ?? 0}<div className="muted">{m.winRate != null ? pct(m.winRate) : ''}{m.netPts != null ? ` · ${sgn(m.netPts, 0)} ${m.unit ?? ''}` : ''}</div></td>
                      <td className="bt-sact">
                        <button className="small" title="Rouvrir : mêmes réglages, résultat recalculé" disabled={phase === 'loading'} onClick={() => reopen(x)}>↻</button>
                        <button className="small" title="Renommer" onClick={() => rename(x)}>✎</button>
                        <button className="small" title="Retirer de la liste" onClick={() => hide(x)}>✕</button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </details>
      </aside>

      <main className="bt-main">
        <div className="bt-bar">
          <button disabled={!r || phase === 'loading'} onClick={() => setPhase(phase === 'playing' ? 'paused' : r && cur >= r.bars.length - 1 ? 'done' : 'playing')}>
            {phase === 'playing' ? '⏸ Pause' : '▶ Lecture'}</button>
          <button disabled={!r || phase === 'playing'} title="Une bougie" onClick={() => r && show(cur + 1)}>⏭ +1</button>
          <button disabled={!r} title="Aller à la fin" onClick={() => { if (r) { show(r.bars.length - 1); setPhase('done') } }}>⏩ Fin</button>
          <button disabled={!r} title="Revenir au début" onClick={() => { if (r) { setPhase('paused'); show(r.start) } }}>⏮ Début</button>
          <button disabled={!r || phase === 'loading'} title="Enregistrer la séance à ce point (elle l'est aussi automatiquement à la fin)" onClick={save}>💾 Enregistrer</button>
          <select value={bt.speed} onChange={(e) => setSpeed(Number(e.target.value))} title="Vitesse de lecture">
            {SPEEDS.map((v) => <option key={v} value={v}>×{v}</option>)}
            <option value={0}>Instantané</option>
          </select>
          {r && (
            <input type="range" className="bt-seek" min={r.start} max={r.bars.length - 1} value={cur}
                   onChange={(e) => { setPhase('paused'); show(Number(e.target.value)) }} title="Avancer / reculer dans l'historique" />
          )}
          <span className="muted small">
            {r ? `${r.symbol} · ${tfLabel(r.tf)} · ${fmtDate(T)} · ${pct(progress)}${phase === 'done' ? ' · terminé' : ''}${saved ? ` · séance n° ${saved.id} enregistrée à ${saved.at}` : ''}` : 'Choisissez une stratégie (ou « Aucune » pour une simple relecture) et lancez le backtest.'}
          </span>
        </div>
        <div className="bt-chart">{p.children}</div>
      </main>
    </div>
  )
}
