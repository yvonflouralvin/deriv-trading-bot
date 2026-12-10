import { useEffect, useMemo, useRef, useState } from 'react'
import type { Drawing, DrawingKind } from 'lightweight-charts-drawing'
import { api, auth, AuthError, type BacktestTrade, type CollectorStatus, DEFAULT_NEWS, type NewsEvent, type NewsPrefs, type SimOrder, type SimPosition, type Timeframe } from './api'
import Chart, { type ChartHandle, type ReplaySource } from './Chart'
import type { ProjectionInstance, ProjectionStats } from './projection'
import type { IndicatorInstance } from './indicators'
import { MEASURE_KINDS, tradeCalc, usd, type FeeModel } from './instruments'
import { DEFAULT_ZONES, type Zone, type ZoneSettings } from './zones'
import type { SignalInstance, SignalResult } from './signals'
import NumberField from './NumberField'
import Backtest, { type BtControl, type BtTools } from './Backtest'
import Toolbox, { type ToolboxTab } from './Toolbox'
import Sidebar from './Sidebar'
import StrategiesPanel from './Strategies'
import TrendsPanel from './Trends'
import { DrawBar, TopBar } from './Toolbar'
import { currentView, listen, plain, post, viewUrl, type ChartCmd } from './sync'

const PREFS = 'monitor.prefs'
interface SymbolTools { indicators: IndicatorInstance[]; signalTools: SignalInstance[] }
interface Prefs {
  symbol: string
  tf: number
  hiddenSignals: number[]   // stratégies du moteur dont les signaux (trades) sont masqués sur le graphique
  magnet: boolean
  showTrades: boolean
  trendBand: boolean
  // indicateurs et outils de signaux PAR ACTIF (analyses différentes selon la paire) ; `indicators` / `signalTools`
  // = ancienne liste commune, reprise comme point de départ pour un actif qui n'a pas encore la sienne
  bySymbol: Record<string, SymbolTools>
  indicators: IndicatorInstance[]
  signalTools: SignalInstance[]   // outils de signaux (onglet Signaux de la boîte à outils)
  projections: ProjectionInstance[]   // autres actifs superposés (onglet Projection)
  toolbox: boolean
  toolboxTab: ToolboxTab
  simAccountId: number | null
  measureLot: number
  measureLots: Record<string, number>
  zones: ZoneSettings
  news: NewsPrefs
}
const NO_NEWS: NewsEvent[] = []
type Overlay = { label: string; symbol: string; tf: number; trades: BacktestTrade[] }
const NO_SIM: never[] = []
/** relecture vide (backtest pas encore lancé) */
const NO_REPLAY: ReplaySource = { id: 0, symbol: '', tf: 60, bars: [], cur: -1, decor: () => ({ markers: [], segments: [], equity: [], lines: [] }) }
/** outils (indicateurs, signaux) du backtest : rangés à part de ceux du graphique réel */
const btKey = (symbol: string) => `backtest:${symbol}`

function loadPrefs(): Prefs {
  const def: Prefs = { symbol: 'R_100', tf: 60, hiddenSignals: [], magnet: true, showTrades: true, trendBand: true,
    bySymbol: {}, indicators: [], signalTools: [], projections: [], toolbox: true, toolboxTab: 'indicators', simAccountId: null,
    measureLot: 0.1, measureLots: {}, zones: DEFAULT_ZONES, news: DEFAULT_NEWS }
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS) ?? '{}')
    if (saved.toolboxTab === 'method') saved.toolboxTab = 'indicators'      // onglet Méthode retiré
    delete saved.method
    delete saved.tab                                                          // ancien panneau de droite
    return { ...def, ...saved, zones: { ...DEFAULT_ZONES, ...(saved.zones ?? {}) }, news: { ...DEFAULT_NEWS, ...(saved.news ?? {}) } }
  } catch {
    return def
  }
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    auth.set(token.trim())
    try {
      await api.watchlist()
      onDone()
    } catch {
      auth.clear()
      setError('Token refusé.')
    }
  }
  return (
    <form className="login" onSubmit={submit}>
      <h1>Monitor</h1>
      <p className="muted">Entrez le token d'accès (variable API_TOKEN du serveur).</p>
      <input type="password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} />
      <button type="submit">Entrer</button>
      {error && <p className="error">{error}</p>}
    </form>
  )
}

export default function App() {
  const [view] = useState(currentView)            // « tout », « graphique » (onglet du graphique seul) ou « outils »
  const hasChart = view !== 'outils'
  const [ready, setReady] = useState<'loading' | 'login' | 'ok'>('loading')
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const [timeframes, setTimeframes] = useState<Timeframe[]>([])
  const [tool, setToolState] = useState<DrawingKind | null>(null)
  const [live, setLive] = useState(false)
  const [clearToken, setClearToken] = useState(0)
  const [toast, setToast] = useState('')
  const [status, setStatus] = useState<Record<string, CollectorStatus>>({})
  const [overlay, setOverlayState] = useState<Overlay | null>(null)
  const [trendTfs, setTrendTfs] = useState<Timeframe[]>([])
  const [drawings, setDrawings] = useState<readonly Drawing[]>([])
  const [price, setPrice] = useState<number | null>(null)
  const [simPositions, setSimPositions] = useState<SimPosition[]>([])
  // annonces économiques marquées sur le graphique (devises de l'actif, impact minimum choisi dans l'onglet News)
  const [news, setNews] = useState<NewsEvent[]>([])
  const [simOrders, setSimOrders] = useState<SimOrder[]>([])
  const [selected, setSelected] = useState<readonly string[]>([])
  const [zones, setZones] = useState<Zone[]>([])
  const [simSignal, setSimSignal] = useState(0)
  const [toolSignals, setToolSignals] = useState<SignalResult[]>([])
  const [projStats, setProjStats] = useState<ProjectionStats[]>([])
  const chartHandle = useRef<ChartHandle | null>(null)
  const [acctFees, setAcctFees] = useState<{ id: number; fees: FeeModel } | null>(null)
  const isBt = view === 'backtest'
  const [replay, setReplay] = useState<ReplaySource | null>(null)
  const btControl = useRef<BtControl | null>(null)
  // actif / UT affichés : ceux de la relecture pendant un backtest
  const chartSymbol = isBt && replay ? replay.symbol : prefs.symbol
  const chartTf = isBt && replay ? replay.tf : prefs.tf
  const fees = acctFees && acctFees.id === prefs.simAccountId ? acctFees.fees : null

  const update = (patch: Partial<Prefs>) => setPrefs((p) => ({ ...p, ...patch }))
  // outils de l'actif affiché (sa propre liste, sinon l'ancienne liste commune)
  const toolsOf = (p: Prefs, symbol = p.symbol): SymbolTools => p.bySymbol[symbol] ?? { indicators: p.indicators, signalTools: p.signalTools }
  // backtest : ses propres outils par actif, au départ une copie de ceux du graphique réel
  const btToolsOf = (p: Prefs, symbol: string): SymbolTools => p.bySymbol[btKey(symbol)] ?? toolsOf(p, symbol)
  const mine = isBt ? btToolsOf(prefs, chartSymbol) : toolsOf(prefs)
  const updateTools = (patch: Partial<SymbolTools>) => setPrefs((p) => isBt
    ? { ...p, bySymbol: { ...p.bySymbol, [btKey(chartSymbol)]: { ...btToolsOf(p, chartSymbol), ...patch } } }
    : { ...p, bySymbol: { ...p.bySymbol, [p.symbol]: { ...toolsOf(p), ...patch } } })
  useEffect(() => localStorage.setItem(PREFS, JSON.stringify(prefs)), [prefs])

  // ---- synchronisation entre onglets ---------------------------------------------------------------
  // préférences modifiées dans un autre onglet : on les applique tout de suite
  useEffect(() => {
    const h = (e: StorageEvent) => { if (e.key === PREFS && e.newValue) setPrefs(loadPrefs()) }
    window.addEventListener('storage', h)
    return () => window.removeEventListener('storage', h)
  }, [])
  // outil de dessin et trades affichés : partagés (la boîte à outils et le graphique peuvent être séparés)
  const setTool = (k: DrawingKind | null) => { setToolState(k); if (!isBt) post({ type: 'tool', kind: k }) }
  const setOverlay = (o: Overlay | null) => { setOverlayState(o); post({ type: 'overlay', overlay: o }) }
  const latest = useRef({ drawings, zones, toolSignals, projStats, price, selected, live, simPositions, simOrders, tool, overlay })
  useEffect(() => { latest.current = { drawings, zones, toolSignals, projStats, price, selected, live, simPositions, simOrders, tool, overlay } })
  const chartState = () => {
    const L = latest.current
    return { type: 'chart' as const, drawings: plain([...L.drawings]) as unknown[], zones: L.zones, toolSignals: L.toolSignals, projStats: L.projStats, price: L.price, selected: [...L.selected], live: L.live }
  }
  // l'onglet du backtest reste à l'écart des autres onglets (graphique / outils séparés)
  useEffect(() => isBt ? undefined : listen((m) => {
    const L = latest.current
    if (m.type === 'tool') setToolState(m.kind)
    else if (m.type === 'overlay') setOverlayState(m.overlay as Overlay | null)
    else if (m.type === 'hello') {
      if (hasChart) post(chartState())
      if (view !== 'graphique') post({ type: 'sim', positions: L.simPositions, orders: L.simOrders })
      post({ type: 'tool', kind: L.tool }); post({ type: 'overlay', overlay: L.overlay })
    } else if (m.type === 'chart' && !hasChart) {
      setDrawings(m.drawings as Drawing[]); setZones(m.zones); setToolSignals(m.toolSignals); setProjStats(m.projStats ?? []); setPrice(m.price); setSelected(m.selected); setLive(m.live)
    } else if (m.type === 'sim' && view === 'graphique') {
      setSimPositions(m.positions); setSimOrders(m.orders)
    } else if (m.type === 'simSignal' && view === 'outils') setSimSignal((n) => n + 1)
    else if (m.type === 'cmd' && hasChart) {
      const c = m.cmd as ChartCmd
      if (c.name === 'clear') setClearToken(Date.now())
      else (chartHandle.current?.[c.name] as ((...a: unknown[]) => void) | undefined)?.(...c.args)
    }
  }), []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!isBt) post({ type: 'hello' }) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // annonces du graphique : un an en arrière (l'historique se construit depuis la mise en service), rafraîchies toutes les 10 min
  useEffect(() => {
    if (!prefs.news.show) return
    let stop = false
    const load = () => api.news({ symbol: chartSymbol, impact: prefs.news.impact, start: Math.floor(Date.now() / 1000) - 365 * 86400 })
      .then((d) => { if (!stop) setNews(d.events) }).catch(() => {})
    load()
    const id = window.setInterval(load, 10 * 60_000)
    return () => { stop = true; window.clearInterval(id) }
  }, [chartSymbol, prefs.news.show, prefs.news.impact]) // eslint-disable-line react-hooks/exhaustive-deps
  // l'onglet du graphique publie ce que la boîte à outils affiche
  useEffect(() => { if (view === 'graphique') post(chartState()) }, [drawings, zones, toolSignals, projStats, price, selected, live]) // eslint-disable-line react-hooks/exhaustive-deps
  // l'onglet des outils publie les positions simulées à dessiner sur le graphique
  useEffect(() => { if (view === 'outils') post({ type: 'sim', positions: simPositions, orders: simOrders }) }, [simPositions, simOrders, view])
  // dans l'onglet des outils, les commandes sur les objets sont envoyées à l'onglet du graphique
  const remoteChart = useMemo(() => {
    const send = (cmd: ChartCmd) => post({ type: 'cmd', cmd })
    const h: ChartHandle = {
      removeDrawing: (id) => send({ name: 'removeDrawing', args: [id] }),
      setDrawingHidden: (id, hidden) => send({ name: 'setDrawingHidden', args: [id, hidden] }),
      selectDrawing: (id) => send({ name: 'selectDrawing', args: [id] }),
      freezeZone: (z) => send({ name: 'freezeZone', args: [z] }),
      setDrawingTfs: (id, tfs) => send({ name: 'setDrawingTfs', args: [id, tfs] }),
    }
    return { current: h }
  }, [])

  const onError = (e: unknown) => {
    if (e instanceof AuthError) { auth.clear(); setReady('login'); return }
    console.error(e)
    setToast(e instanceof Error ? e.message : String(e))
    window.setTimeout(() => setToast(''), 5000)
  }

  const start = () => {
    api.timeframes()
      .then((tfs) => {
        setTimeframes(tfs)
        setReady('ok')
        api.trendConfig().then((c) => setTrendTfs(c.tfs)).catch(() => {})
      })
      .catch((e) => (e instanceof AuthError ? setReady('login') : onError(e)))
  }
  useEffect(start, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (ready !== 'ok') return
    const poll = () => api.status().then(setStatus).catch(() => setStatus({}))
    poll()
    const id = window.setInterval(poll, 5000)
    return () => window.clearInterval(id)
  }, [ready])

  // réglages de frais du compte simulé sélectionné (pour les mesures de gain)
  useEffect(() => {
    if (ready !== 'ok' || prefs.simAccountId == null) return
    const load = () => api.simAccount(prefs.simAccountId!).then((a) =>
      setAcctFees({ id: a.id, fees: { leverage: a.leverage, commission_mode: a.commission_mode, commission_value: a.commission_value } }))
      .catch(() => setAcctFees(null))
    load()
    const id = window.setInterval(load, 30_000)
    return () => window.clearInterval(id)
  }, [ready, prefs.simAccountId, simSignal])

  if (ready === 'loading') return <div className="center muted">Connexion…</div>
  if (ready === 'login') return <Login onDone={start} />

  const tfLabel = timeframes.find((t) => t.tf === chartTf)?.label ?? `${chartTf}s`
  const pickSymbol = (symbol: string) => (isBt ? btControl.current?.setSymbol(symbol) : update({ symbol }))
  const pickTf = (tf: number) => (isBt ? btControl.current?.setTf(tf) : update({ tf }))
  const barProps = {
    timeframes, tf: chartTf, onTf: pickTf,
    tool, onTool: setTool, magnet: prefs.magnet, onMagnet: (magnet: boolean) => update({ magnet }),
    onClearDrawings: () => {
      if (!window.confirm(`Effacer tous les dessins ${isBt ? 'du backtest ' : ''}de ${chartSymbol} ?`)) return
      if (hasChart) setClearToken(Date.now()); else post({ type: 'cmd', cmd: { name: 'clear', args: [] } })
    },
    live,
  }
  const openChartTab = () => window.open(viewUrl('graphique'), 'monitor-graphique')
  const separate = () => { openChartTab(); window.location.href = viewUrl('outils') }
  const together = () => { window.location.href = viewUrl('tout') }

  const panels = {
    watchlist: <Sidebar selected={chartSymbol} onSelect={pickSymbol} onError={onError} status={status.collector ?? null} />,
    trends: <TrendsPanel selected={chartSymbol} trendTfs={trendTfs} onSelect={pickSymbol} onError={onError} />,
    strategies: (
      <StrategiesPanel
        symbol={prefs.symbol} tf={prefs.tf} timeframes={timeframes}
        hiddenSignals={prefs.hiddenSignals} onHiddenSignals={(hiddenSignals) => update({ hiddenSignals })}
        showTrades={prefs.showTrades}
        engineAlive={status.engine ? Boolean(status.engine.alive) : null}
        onFocus={(symbol, tf) => { pickSymbol(symbol); pickTf(tf) }}
        onOverlay={setOverlay}
        onError={onError}
      />
    ),
  }
  const toolbox = (
    <Toolbox
      tab={prefs.toolboxTab} onTab={(toolboxTab) => update({ toolboxTab })}
      symbol={chartSymbol} tf={chartTf} onTf={pickTf} timeframes={timeframes} price={price}
      indicators={mine.indicators} onIndicators={(indicators) => updateTools({ indicators })}
      tool={tool} onTool={setTool} magnet={prefs.magnet} onMagnet={(magnet) => update({ magnet })}
      drawings={drawings} chart={hasChart ? chartHandle : remoteChart} onClearDrawings={barProps.onClearDrawings}
      accountId={prefs.simAccountId} onAccountId={(simAccountId) => update({ simAccountId })}
      onSimPositions={setSimPositions} onSimOrders={setSimOrders} simSignal={simSignal}
      newsPrefs={prefs.news} onNewsPrefs={(n) => update({ news: n })}
      measureLot={prefs.measureLot} onMeasureLot={(measureLot) => update({ measureLot })}
      measureLots={prefs.measureLots} onMeasureLots={(measureLots) => update({ measureLots })}
      fees={fees}
      signalTools={mine.signalTools} onSignalTools={(signalTools) => updateTools({ signalTools })} toolSignals={toolSignals}
      projections={prefs.projections} onProjections={(projections) => update({ projections })} projStats={projStats}
      zoneSettings={prefs.zones} onZoneSettings={(z) => update({ zones: z })} zones={zones}
      panels={panels}
      hideTabs={isBt ? ['trading'] : undefined}
      onClose={view === 'outils' ? undefined : () => update({ toolbox: false })}
    />
  )

  if (view === 'outils') {
    return (
      <div className="layout v-outils">
        <TopBar {...barProps} />
        <main className="main">
          <div className="detached-bar">
            <span className="muted small">Boîte à outils · le graphique est dans un autre onglet{live ? '' : ' (aucun onglet graphique ouvert ?)'}</span>
            <span className="grow" />
            <button onClick={openChartTab} title="Ouvrir (ou retrouver) l'onglet du graphique">⧉ Ouvrir le graphique</button>
            <button onClick={together} title="Remettre le graphique et les outils dans cet onglet">Rassembler</button>
          </div>
          {toolbox}
        </main>
        {toast && <div className="toast">{toast}</div>}
      </div>
    )
  }

  const flags = (
    <div className="chart-flags">
      <button className={prefs.trendBand ? 'on' : ''} onClick={() => update({ trendBand: !prefs.trendBand })}
              title="Bande de tendance multi-timeframe sous le graphique">Tendances</button>
      <button className={prefs.showTrades ? 'on' : ''} onClick={() => update({ showTrades: !prefs.showTrades })}
              title="Afficher les trades du moteur (P = paper, D = démo)">Trades du moteur</button>
      {view === 'tout' || isBt ? (
        <>
          <button className={prefs.toolbox ? 'on' : ''} onClick={() => update({ toolbox: !prefs.toolbox })}
                  title="Watchlist, tendances, stratégies, indicateurs, signaux, objets et trading simulé">🧰 Boîte à outils</button>
          {!isBt && <button onClick={separate} title="Ouvrir le graphique dans un nouvel onglet ; cet onglet garde la boîte à outils">⧉ Séparer</button>}
        </>
      ) : (
        <button onClick={together} title="Remettre la boîte à outils dans cet onglet">Rassembler ici</button>
      )}
      {!isBt && <button onClick={() => window.open(viewUrl('backtest'), 'monitor-backtest')}
              title="Rejouer une stratégie (outil de signaux) sur une période passée, à la vitesse choisie">🧪 Backtest</button>}
      {!isBt && overlay && (
        <span className="flag">
          {overlay.label} · {overlay.trades.length} trades
          <button onClick={() => setOverlay(null)} title="Masquer">✕</button>
        </span>
      )}
    </div>
  )
  const chartArea = (
    <div className="chart-area">
      <Chart
        symbol={chartSymbol}
        tf={chartTf}
        tfLabel={tfLabel}
        tool={tool}
        magnet={prefs.magnet}
        hiddenSignals={prefs.hiddenSignals}
        signalTools={mine.signalTools}
        onToolSignals={setToolSignals}
        projections={prefs.projections}
        onProjectionStats={setProjStats}
        clearToken={clearToken}
        overlay={isBt ? null : overlay}
        showTrades={prefs.showTrades}
        trendBand={prefs.trendBand}
        trendTfs={trendTfs}
        indicators={mine.indicators}
        measureLot={prefs.measureLot}
        measureLots={prefs.measureLots}
        fees={fees}
        simPositions={isBt ? NO_SIM : simPositions}
        news={prefs.news.show ? news : NO_NEWS}
        simOrders={isBt ? NO_SIM : simOrders}
        zones={prefs.zones}
        onZones={setZones}
        onSelection={setSelected}
        handle={chartHandle}
        onDrawings={setDrawings}
        onPrice={setPrice}
        onSim={() => { setSimSignal((n) => n + 1); post({ type: 'simSignal' }) }}
        onToolDone={() => setTool(null)}
        onLive={setLive}
        onError={onError}
        replay={isBt ? replay ?? NO_REPLAY : undefined}
      />
      {(() => {
        const d = drawings.find((x) => selected.includes(x.id) && MEASURE_KINDS.has(x.kind))
        const pts = (d as { points?: { price: number }[] } | undefined)?.points
        if (!d || !pts || pts.length < 2) return null
        const lots = prefs.measureLots[d.id] ?? prefs.measureLot
        const c = tradeCalc(chartSymbol, pts[0].price, pts[1].price, lots, fees ?? undefined)
        const up = pts[1].price >= pts[0].price
        return (
          <div className="measure-float">
            <strong>Mesure de gain</strong>
            <label>Lot <NumberField min={0.01} max={1000} step={0.01} value={lots}
              onChange={(v) => { if (v != null && v > 0) update({ measureLots: { ...prefs.measureLots, [d.id]: v } }) }} /></label>
            <span>{c.pips >= 0 ? '+' : ''}{c.pips.toFixed(1)} pips</span>
            <span className="up">{usd(Math.abs(c.gross))}</span>
            <span className="muted">net {usd(up ? c.netBuy : c.netSell)} · commission {usd(-c.commission)} · marge {usd(c.margin).replace('+', '')}</span>
          </div>
        )
      })()}
      {(view === 'tout' || isBt) && prefs.toolbox && toolbox}
    </div>
  )

  if (isBt) {
    return (
      <div className="layout v-backtest">
        <TopBar {...barProps} />
        <DrawBar {...barProps} />
        <main className="main">
          <Backtest
            symbol={prefs.symbol} tf={prefs.tf} timeframes={timeframes} chartTools={toolsOf(prefs).signalTools}
            tools={(symbol) => btToolsOf(prefs, symbol)}
            onTools={(symbol, t: BtTools) => setPrefs((p) => ({ ...p, bySymbol: { ...p.bySymbol, [btKey(symbol)]: t } }))}
            chart={chartHandle} onReplay={setReplay} onControl={(c) => { btControl.current = c }} onError={onError}
          >
            {flags}
            {chartArea}
          </Backtest>
        </main>
        {toast && <div className="toast">{toast}</div>}
      </div>
    )
  }

  return (
    <div className={`layout ${view === 'graphique' ? 'v-graphique' : ''}`}>
      <TopBar {...barProps} />
      <DrawBar {...barProps} />
      <main className="main">
        {flags}
        {chartArea}
      </main>
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
