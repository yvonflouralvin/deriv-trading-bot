// Backtest graphique : on choisit l'actif, l'outil de signaux (la « stratégie »), ses réglages, l'unité de temps et
// l'intervalle de dates ; le graphique rejoue l'historique bougie par bougie à la vitesse choisie, avec les entrées,
// les sorties (objectif / stop), la courbe des gains et le bilan qui se mettent à jour pendant la lecture.
// Les signaux sont calculés une seule fois sur tout l'intervalle : chaque outil est causal (test « préfixe »), le
// résultat est donc le même qu'un recalcul à chaque bougie ; la lecture ne montre que ce qui était connu à l'instant.

import { useEffect, useRef, useState } from 'react'
import {
  CandlestickSeries, ColorType, CrosshairMode, LineSeries, LineStyle, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts'
import { api, type Candle, type Timeframe, type WatchItem } from './api'
import { computeSignals, SIGNAL_TOOLS, signalToolDef, signalToolLabel, type SignalInstance, type ToolSignal } from './signals'
import { AI_READY_EVENT, setAiContext } from './aiClient'
import { pipSize } from './instruments'
import { viewUrl } from './sync'
import NumberField from './NumberField'

const t = (s: number) => s as UTCTimestamp
const KEY = 'monitor.backtest'
const SPEEDS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]   // bougies par seconde ; 0 = instantané
const WARMUP = 500                                           // bougies chargées avant le début (indicateurs, figures, IA)
const MAX_BARS = 300_000

interface BtPrefs { symbol: string; tf: number; toolId: string; params: Record<string, Record<string, number>>; from: string; to: string; speed: number }
const day = (d: Date) => d.toISOString().slice(0, 10)
function loadPrefs(symbol: string, tf: number): BtPrefs {
  const now = Date.now()
  const def: BtPrefs = { symbol, tf, toolId: 'rsi-bol', params: {}, from: day(new Date(now - 30 * 86400e3)), to: day(new Date(now)), speed: 20 }
  try { return { ...def, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') } } catch { return def }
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
}

interface Props { symbol: string; tf: number; timeframes: Timeframe[]; chartTools: SignalInstance[]; onError: (e: unknown) => void }

export default function Backtest(p: Props) {
  const [bt, setBt] = useState<BtPrefs>(() => loadPrefs(p.symbol, p.tf))
  const set = (x: Partial<BtPrefs>) => setBt((prev) => { const n = { ...prev, ...x }; localStorage.setItem(KEY, JSON.stringify(n)); return n })
  const [watch, setWatch] = useState<WatchItem[]>([])
  const [phase, setPhase] = useState<'idle' | 'loading' | 'paused' | 'playing' | 'done'>('idle')
  const [msg, setMsg] = useState('')
  const [snap, setSnap] = useState<{ r: Run; cur: number; nE: number; nX: number } | null>(null)   // ce qu'affiche le bilan
  const box = useRef<HTMLDivElement>(null)
  const chart = useRef<IChartApi | null>(null)
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const equity = useRef<ISeriesApi<'Line'> | null>(null)
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  const lines = useRef<IPriceLine[]>([])
  const run = useRef<Run | null>(null)

  const d = signalToolDef(bt.toolId) ?? SIGNAL_TOOLS[0]
  const q: Record<string, number> = { ...defaults(d.id), ...(bt.params[d.id] ?? {}) }
  const settingsKey = JSON.stringify([bt.symbol, bt.tf, d.id, q, bt.from, bt.to])

  useEffect(() => { api.watchlist().then(setWatch).catch(p.onError) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- graphique : bougies en haut, courbe des gains (pips nets cumulés) en bas --------------------------------
  useEffect(() => {
    const c = createChart(box.current!, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: '#131722' }, textColor: '#d1d4dc', fontSize: 12 },
      grid: { vertLines: { color: '#1e222d' }, horzLines: { color: '#1e222d' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#2a2e39' },
      timeScale: { borderColor: '#2a2e39', timeVisible: true, secondsVisible: false, rightOffset: 8 },
    })
    candles.current = c.addSeries(CandlestickSeries, { upColor: '#26a69a', downColor: '#ef5350', wickUpColor: '#26a69a', wickDownColor: '#ef5350', borderVisible: false })
    markers.current = createSeriesMarkers(candles.current, [])
    equity.current = c.addSeries(LineSeries, { color: '#f5c542', lineWidth: 2, title: 'pips nets cumulés', priceLineVisible: false,
                                              priceFormat: { type: 'price', precision: 0, minMove: 1 } }, 1)
    try { c.panes()[1]?.setHeight(130) } catch { /* ancienne version : hauteur par défaut */ }
    chart.current = c
    return () => { c.remove(); chart.current = null }
  }, [])

  /** affiche l'historique jusqu'à la bougie `to` (incluse) ; `reset` redessine tout */
  function show(to: number, reset: boolean) {
    const r = run.current, s = candles.current
    if (!r || !s) return
    to = Math.max(r.start, Math.min(r.bars.length - 1, to))
    const bar = (b: Candle) => ({ time: t(b.time), open: b.open, high: b.high, low: b.low, close: b.close })
    // grand saut (fin, curseur, vitesse élevée) : tout redessiner coûte moins cher que des milliers de mises à jour
    if (reset || to < r.cur || to - r.cur > 200) { s.setData(r.bars.slice(0, to + 1).map(bar)); r.nE = r.nX = -1 }
    else for (let i = r.cur + 1; i <= to; i++) s.update(bar(r.bars[i]))
    r.cur = to
    const T = r.bars[to].time
    let nE = r.events.findIndex((x) => x.time > T); if (nE < 0) nE = r.events.length
    let nX = r.exits.findIndex((x) => x.exit!.time > T); if (nX < 0) nX = r.exits.length
    if (nE !== r.nE || nX !== r.nX) {
      const def = signalToolDef(r.inst.id)!
      const m: SeriesMarker<Time>[] = []
      for (const x of r.events.slice(0, nE)) {
        const up = x.side === 'up'
        m.push({ time: t(x.time), position: up ? 'belowBar' : 'aboveBar', shape: x.mark ? 'square' : up ? 'arrowUp' : 'arrowDown',
                 color: up ? def.color.up : def.color.down, text: x.label ?? def.short })
      }
      for (const x of r.exits.slice(0, nX)) {
        const up = x.side === 'up'
        m.push({ time: t(x.exit!.time), position: up ? 'aboveBar' : 'belowBar', shape: 'circle',
                 color: x.exit!.pips > 0 ? '#26a69a' : '#ef5350', text: sgn(x.exit!.pips, 0) })
      }
      markers.current?.setMarkers(m.sort((a, b) => (a.time as number) - (b.time as number)))
      // courbe des gains : un point par sortie (le dernier si plusieurs sorties sur la même bougie)
      const pts: { time: UTCTimestamp; value: number }[] = [{ time: t(r.bars[r.start].time), value: 0 }]
      let cum = 0
      for (const x of r.exits.slice(0, nX)) {
        cum += x.exit!.pips - r.inst.params.cost
        const tt = t(Math.max(x.exit!.time, r.bars[r.start].time))
        if (pts[pts.length - 1].time === tt) pts[pts.length - 1].value = cum; else pts.push({ time: tt, value: cum })
      }
      equity.current?.setData(pts)
      r.nE = nE; r.nX = nX
    }
    // trade en cours : entrée, objectif et stop
    for (const l of lines.current) s.removePriceLine(l)
    lines.current = []
    const open = r.events.slice(0, nE).reverse().find((x) => !x.mark && (!x.exit || x.exit.time > T) && (x.tp != null || x.sl != null))
    if (open) {
      lines.current.push(s.createPriceLine({ price: open.price, color: '#9598a1', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: open.side === 'up' ? 'achat' : 'vente' }))
      if (open.tp != null) lines.current.push(s.createPriceLine({ price: open.tp, color: '#26a69a', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'objectif' }))
      if (open.sl != null) lines.current.push(s.createPriceLine({ price: open.sl, color: '#ef5350', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'stop' }))
    }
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
    r.exits = r.events.filter((x) => x.exit && !x.mark).sort((a, b) => a.exit!.time - b.exit!.time)
    r.nE = r.nX = -1
  }

  // les outils IA reçoivent leurs probabilités plus tard : on recalcule à leur arrivée
  useEffect(() => {
    const on = () => { const r = run.current; if (r) { compute(); show(r.cur, false) } }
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
        show(to, false)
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
    if (v === 0 && r && phase === 'playing') { show(r.bars.length - 1, false); chart.current?.timeScale().scrollToRealTime(); setPhase('done') }
  }

  async function launch() {
    const fromTs = Date.parse(`${bt.from}T00:00:00Z`) / 1000, toTs = Date.parse(`${bt.to}T00:00:00Z`) / 1000 + 86400
    if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || toTs <= fromTs) { setMsg('La date de fin doit être après la date de début.'); return }
    setPhase('loading'); setMsg('Chargement des bougies…')
    try {
      const bars = await loadRange(bt.symbol, bt.tf, fromTs - WARMUP * bt.tf, toTs, (n) => setMsg(`Chargement… ${n.toLocaleString('fr-FR')} bougies`))
      const start = bars.findIndex((b) => b.time >= fromTs)
      if (start < 0) {
        setPhase('idle')
        setMsg(bars.length ? `Aucune bougie dans cet intervalle : l'historique s'arrête le ${fmtDate(bars[bars.length - 1].time)}.` : 'Aucune bougie pour cet actif dans cette unité de temps.')
        return
      }
      run.current = { bars, start, cur: start, inst: { uid: 'backtest', id: d.id, params: q, visible: true }, pip: pipSize(bt.symbol),
                      tf: bt.tf, symbol: bt.symbol, key: settingsKey, events: [], exits: [], nE: -1, nX: -1 }
      compute()
      show(start, true)
      // précision de l'axe des prix adaptée à l'actif (comme le graphique principal), après les données
      const dec = Math.min(8, Math.max(2, ...bars.slice(-200).map((x) => (String(x.close).split('.')[1] ?? '').length)))
      candles.current?.applyOptions({ priceFormat: { type: 'price', precision: dec, minMove: 10 ** -dec } })
      chart.current?.timeScale().setVisibleLogicalRange({ from: start - 150, to: start + 30 })
      const n = bars.length - start
      setMsg(`${n.toLocaleString('fr-FR')} bougies à rejouer, du ${fmtDate(bars[start].time)} au ${fmtDate(bars[bars.length - 1].time)}`
        + (start < 50 ? ` · peu d'historique avant le début (${start} bougies) : les premiers signaux peuvent manquer.` : ''))
      if (bt.speed === 0) { show(bars.length - 1, false); chart.current?.timeScale().scrollToRealTime(); setPhase('done') } else setPhase('playing')
    } catch (e) {
      setPhase('idle'); setMsg(e instanceof Error ? e.message : String(e))
    }
  }

  // ---- bilan à la bougie en cours ---------------------------------------------------------------------------------
  const r = snap?.r ?? null
  const cur = snap?.cur ?? 0
  const closed = snap ? snap.r.exits.slice(0, Math.max(0, snap.nX)) : []
  const shown = snap ? snap.r.events.slice(0, Math.max(0, snap.nE)).filter((x) => !x.mark) : []
  const cost = r?.inst.params.cost ?? q.cost ?? 0
  const wins = closed.filter((x) => x.exit!.pips > 0).length
  const gross = closed.reduce((s, x) => s + x.exit!.pips, 0)
  const net = gross - cost * closed.length
  let peak = 0, dd = 0, cum = 0
  for (const x of closed) { cum += x.exit!.pips - cost; peak = Math.max(peak, cum); dd = Math.min(dd, cum - peak) }
  const wr = closed.length ? wins / closed.length : 0
  const margin = closed.length ? 1.96 * Math.sqrt((wr * (1 - wr)) / closed.length) : 0
  const ip = r?.inst.params ?? q
  const be = ip.tp > 0 && ip.sl > 0 && !ip.figTp && !ip.figSl ? { gross: ip.sl / (ip.tp + ip.sl), net: (ip.sl + cost) / (ip.tp + ip.sl) } : null
  const T = r ? r.bars[cur].time : 0
  const openNow = r ? shown.filter((x) => !x.exit || x.exit.time > T).filter((x) => x.tp != null || x.sl != null).length : 0
  const progress = r ? (cur - r.start) / Math.max(1, r.bars.length - 1 - r.start) : 0
  const stale = r != null && r.key !== settingsKey
  const tfLabel = (tf: number) => p.timeframes.find((x) => x.tf === tf)?.label ?? `${tf}s`
  const symbols = watch.some((w) => w.symbol === bt.symbol) ? watch : [{ symbol: bt.symbol, display_name: bt.symbol } as WatchItem, ...watch]

  return (
    <div className="bt">
      <aside className="bt-side">
        <div className="bt-head">
          <strong>🧪 Backtest graphique</strong>
          <a className="muted small" href={viewUrl('tout')}>← graphique</a>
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
          <label><span>Stratégie (outil de signaux)</span>
            <select value={d.id} onChange={(e) => set({ toolId: e.target.value })}>
              {SIGNAL_TOOLS.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select></label>
          {p.chartTools.length > 0 && (
            <label><span>Reprendre les réglages d'un outil du graphique</span>
              <select value="" onChange={(e) => {
                const s = p.chartTools.find((x) => x.uid === e.target.value)
                if (s) set({ toolId: s.id, params: { ...bt.params, [s.id]: { ...s.params } } })
              }}>
                <option value="">—</option>
                {p.chartTools.filter((s) => signalToolDef(s.id)).map((s) => <option key={s.uid} value={s.uid}>{signalToolLabel(s)}</option>)}
              </select></label>
          )}
          <p className="muted small">{d.description}</p>
          <details>
            <summary className="small">Réglages ({d.params.length})</summary>
            <div className="tb-params">
              {d.params.map((pr) => (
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
          <button className="primary bt-go" disabled={phase === 'loading'} onClick={launch}>
            {phase === 'loading' ? 'Chargement…' : r ? '▶ Relancer' : '▶ Lancer le backtest'}</button>
          {stale && <p className="small warn">Réglages modifiés : relancez pour les appliquer.</p>}
          {msg && <p className="muted small">{msg}</p>}
        </div>

        {r && (
          <div className="tb-card">
            <strong className="small">Bilan au {fmtDate(T)}</strong>
            <table className="tb-table bt-stats">
              <tbody>
                <tr><td>Signaux</td><td>{shown.length}</td></tr>
                <tr><td>Trades clôturés</td><td>{closed.length}{openNow ? ` (+${openNow} en cours)` : ''}</td></tr>
                <tr><td>Gagnants</td><td>{closed.length ? `${pct(wr)} ± ${pct(margin)}` : '—'}</td></tr>
                {be && <tr><td>Rentable au-dessus de</td><td>{pct(be.gross)} brut · {pct(be.net)} avec frais</td></tr>}
                <tr><td>Résultat brut</td><td className={gross >= 0 ? 'up' : 'down'}>{sgn(gross, 0)} pips</td></tr>
                <tr><td>Résultat net (frais {cost} pips/trade)</td><td className={net >= 0 ? 'up' : 'down'}>{sgn(net, 0)} pips</td></tr>
                {closed.length > 0 && <tr><td>Net par trade</td><td className={net >= 0 ? 'up' : 'down'}>{sgn(net / closed.length, 2)} pips</td></tr>}
                <tr><td>Pire repli (net)</td><td className="down">{sgn(dd, 0)} pips</td></tr>
              </tbody>
            </table>
            <p className="muted small">
              Simulation : entrée à la clôture de la bougie du signal ; si l'objectif et le stop sont touchés dans la même bougie, le stop compte.
              {closed.length < 300 ? ' Moins de 300 trades : la marge d’erreur est large.' : ''} Comparez toujours à des entrées au hasard. {d.note}
            </p>
            {closed.length > 0 && (
              <table className="tb-table trades">
                <thead><tr><th>Entrée</th><th>Sens</th><th>Prix</th><th>Sortie</th></tr></thead>
                <tbody>
                  {closed.slice(-40).reverse().map((x) => (
                    <tr key={`${x.time}-${x.side}`} title={x.detail} className="clickable"
                        onClick={() => chart.current?.timeScale().setVisibleRange({ from: t(x.time - 60 * r.tf), to: t(x.exit!.time + 30 * r.tf) })}>
                      <td>{fmtDate(x.time)}</td>
                      <td className={x.side === 'up' ? 'up' : 'down'}>{x.side === 'up' ? '▲ achat' : '▼ vente'}{x.label ? <span className="muted"> · {x.label}</span> : null}</td>
                      <td>{fmtPx(x.price)}</td>
                      <td className={x.exit!.pips > 0 ? 'up' : 'down'}>{x.exit!.kind === 'tp' ? 'objectif' : 'stop'} {sgn(x.exit!.pips, 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </aside>

      <main className="bt-main">
        <div className="bt-bar">
          <button disabled={!r || phase === 'loading'} onClick={() => setPhase(phase === 'playing' ? 'paused' : r && cur >= r.bars.length - 1 ? 'done' : 'playing')}>
            {phase === 'playing' ? '⏸ Pause' : '▶ Lecture'}</button>
          <button disabled={!r || phase === 'playing'} title="Une bougie" onClick={() => r && show(cur + 1, false)}>⏭ +1</button>
          <button disabled={!r} title="Aller à la fin" onClick={() => { if (r) { show(r.bars.length - 1, false); chart.current?.timeScale().scrollToRealTime(); setPhase('done') } }}>⏩ Fin</button>
          <button disabled={!r} title="Revenir au début" onClick={() => { if (r) { setPhase('paused'); show(r.start, true); chart.current?.timeScale().setVisibleLogicalRange({ from: r.start - 150, to: r.start + 30 }) } }}>⏮ Début</button>
          <select value={bt.speed} onChange={(e) => setSpeed(Number(e.target.value))} title="Vitesse de lecture">
            {SPEEDS.map((v) => <option key={v} value={v}>×{v}</option>)}
            <option value={0}>Instantané</option>
          </select>
          {r && (
            <input type="range" className="bt-seek" min={r.start} max={r.bars.length - 1} value={cur}
                   onChange={(e) => { setPhase('paused'); show(Number(e.target.value), false) }} title="Avancer / reculer dans l'historique" />
          )}
          <span className="muted small">
            {r ? `${bt.symbol} · ${tfLabel(r.tf)} · ${fmtDate(T)} · ${pct(progress)}${phase === 'done' ? ' · terminé' : ''}` : 'Choisissez une stratégie et lancez le backtest.'}
          </span>
        </div>
        <div className="bt-chart" ref={box} />
      </main>
    </div>
  )
}
