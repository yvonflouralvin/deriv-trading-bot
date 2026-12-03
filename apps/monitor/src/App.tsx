import { useEffect, useMemo, useRef, useState } from 'react'
import type { Drawing, DrawingKind } from 'lightweight-charts-drawing'
import { api, auth, AuthError, type BacktestTrade, type CollectorStatus, type SimOrder, type SimPosition, type Timeframe } from './api'
import Chart, { type ChartHandle } from './Chart'
import type { IndicatorInstance } from './indicators'
import { MEASURE_KINDS, tradeCalc, usd, type FeeModel } from './instruments'
import { DEFAULT_ZONES, type Zone, type ZoneSettings } from './zones'
import { METHOD_TFS, computeMethod } from './method'
import type { Candle } from './api'
import NumberField from './NumberField'
import Toolbox, { type ToolboxTab } from './Toolbox'
import Sidebar from './Sidebar'
import StrategiesPanel from './Strategies'
import TrendsPanel from './Trends'
import { DrawBar, TopBar } from './Toolbar'

const PREFS = 'monitor.prefs'
const NO_EVENTS: never[] = []
interface Prefs {
  symbol: string
  tf: number
  hiddenSignals: number[]   // stratégies du moteur dont les signaux (trades) sont masqués sur le graphique
  method: boolean           // méthode 4 UT : signaux affichés sur le graphique
  magnet: boolean
  tab: 'watchlist' | 'trends' | 'strategies'
  showTrades: boolean
  trendBand: boolean
  indicators: IndicatorInstance[]
  toolbox: boolean
  toolboxTab: ToolboxTab
  simAccountId: number | null
  measureLot: number
  measureLots: Record<string, number>
  zones: ZoneSettings
}
type Overlay = { label: string; symbol: string; tf: number; trades: BacktestTrade[] }

function loadPrefs(): Prefs {
  const def: Prefs = { symbol: 'R_100', tf: 60, hiddenSignals: [], method: false, magnet: true, tab: 'watchlist', showTrades: true, trendBand: true,
    indicators: [], toolbox: true, toolboxTab: 'indicators', simAccountId: null,
    measureLot: 0.1, measureLots: {}, zones: DEFAULT_ZONES }
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS) ?? '{}')
    return { ...def, ...saved, zones: { ...DEFAULT_ZONES, ...(saved.zones ?? {}) } }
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
  const [ready, setReady] = useState<'loading' | 'login' | 'ok'>('loading')
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const [timeframes, setTimeframes] = useState<Timeframe[]>([])
  const [tool, setTool] = useState<DrawingKind | null>(null)
  const [live, setLive] = useState(false)
  const [clearToken, setClearToken] = useState(0)
  const [toast, setToast] = useState('')
  const [status, setStatus] = useState<Record<string, CollectorStatus>>({})
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  const [trendTfs, setTrendTfs] = useState<Timeframe[]>([])
  const [drawings, setDrawings] = useState<readonly Drawing[]>([])
  const [price, setPrice] = useState<number | null>(null)
  const [simPositions, setSimPositions] = useState<SimPosition[]>([])
  const [simOrders, setSimOrders] = useState<SimOrder[]>([])
  const [selected, setSelected] = useState<readonly string[]>([])
  const [zones, setZones] = useState<Zone[]>([])
  const [simSignal, setSimSignal] = useState(0)
  const chartHandle = useRef<ChartHandle | null>(null)
  const [acctFees, setAcctFees] = useState<{ id: number; fees: FeeModel } | null>(null)
  const fees = acctFees && acctFees.id === prefs.simAccountId ? acctFees.fees : null

  // ---- méthode 4 UT : bougies Daily, H4, H1, 15m rechargées chaque minute quand la méthode est affichée ou consultée
  const methodOn = prefs.method || (prefs.toolbox && prefs.toolboxTab === 'method')
  const [methodData, setMethodData] = useState<{ symbol: string; data: Record<number, Candle[]> } | null>(null)
  useEffect(() => {
    if (!methodOn || ready !== 'ok') return
    let stop = false
    const sym = prefs.symbol
    const load = () => Promise.all(METHOD_TFS.map((tf) => api.candles(sym, tf, undefined, tf === 86400 ? 400 : 1500)))
      .then((l) => { if (!stop) setMethodData({ symbol: sym, data: Object.fromEntries(METHOD_TFS.map((tf, i) => [tf, l[i]])) }) })
      .catch(onError)
    load()
    const id = window.setInterval(load, 60_000)
    return () => { stop = true; window.clearInterval(id) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [methodOn, prefs.symbol, ready])
  const method = useMemo(() => (methodOn && methodData && methodData.symbol === prefs.symbol ? computeMethod(methodData.data) : null),
                         [methodOn, methodData, prefs.symbol])

  const update = (patch: Partial<Prefs>) => setPrefs((p) => ({ ...p, ...patch }))
  useEffect(() => localStorage.setItem(PREFS, JSON.stringify(prefs)), [prefs])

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

  const tfLabel = timeframes.find((t) => t.tf === prefs.tf)?.label ?? `${prefs.tf}s`
  const barProps = {
    timeframes, tf: prefs.tf, onTf: (tf: number) => update({ tf }),
    tool, onTool: setTool, magnet: prefs.magnet, onMagnet: (magnet: boolean) => update({ magnet }),
    onClearDrawings: () => {
      if (window.confirm(`Effacer tous les dessins de ${prefs.symbol} ?`)) setClearToken(Date.now())
    },
    live,
  }

  return (
    <div className="layout">
      <TopBar {...barProps} />
      <DrawBar {...barProps} />
      <main className="main">
        <div className="chart-flags">
          <button className={prefs.trendBand ? 'on' : ''} onClick={() => update({ trendBand: !prefs.trendBand })}
                  title="Bande de tendance multi-timeframe sous le graphique">Tendances</button>
          <button className={prefs.showTrades ? 'on' : ''} onClick={() => update({ showTrades: !prefs.showTrades })}
                  title="Afficher les trades du moteur (P = paper, D = démo)">Trades du moteur</button>
          <button className={prefs.toolbox ? 'on' : ''} onClick={() => update({ toolbox: !prefs.toolbox })}
                  title="Indicateurs, objets et trading simulé">🧰 Boîte à outils</button>
          {overlay && (
            <span className="flag">
              {overlay.label} · {overlay.trades.length} trades
              <button onClick={() => setOverlay(null)} title="Masquer">✕</button>
            </span>
          )}
        </div>
        <div className="chart-area">
        <Chart
          symbol={prefs.symbol}
          tf={prefs.tf}
          tfLabel={tfLabel}
          tool={tool}
          magnet={prefs.magnet}
          hiddenSignals={prefs.hiddenSignals}
          methodEvents={prefs.method && method ? method.events[prefs.tf] ?? [] : NO_EVENTS}
          clearToken={clearToken}
          overlay={overlay}
          showTrades={prefs.showTrades}
          trendBand={prefs.trendBand}
          trendTfs={trendTfs}
          indicators={prefs.indicators}
          measureLot={prefs.measureLot}
          measureLots={prefs.measureLots}
          fees={fees}
          simPositions={simPositions}
          simOrders={simOrders}
          zones={prefs.zones}
          onZones={setZones}
          onSelection={setSelected}
          handle={chartHandle}
          onDrawings={setDrawings}
          onPrice={setPrice}
          onSim={() => setSimSignal((n) => n + 1)}
          onToolDone={() => setTool(null)}
          onLive={setLive}
          onError={onError}
        />
        {(() => {
          const d = drawings.find((x) => selected.includes(x.id) && MEASURE_KINDS.has(x.kind))
          const pts = (d as { points?: { price: number }[] } | undefined)?.points
          if (!d || !pts || pts.length < 2) return null
          const lots = prefs.measureLots[d.id] ?? prefs.measureLot
          const c = tradeCalc(prefs.symbol, pts[0].price, pts[1].price, lots, fees ?? undefined)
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
        {prefs.toolbox && (
          <Toolbox
            tab={prefs.toolboxTab} onTab={(toolboxTab) => update({ toolboxTab })}
            symbol={prefs.symbol} tf={prefs.tf} onTf={(tf) => update({ tf })} timeframes={timeframes} price={price}
            indicators={prefs.indicators} onIndicators={(indicators) => update({ indicators })}
            tool={tool} onTool={setTool} magnet={prefs.magnet} onMagnet={(magnet) => update({ magnet })}
            drawings={drawings} chart={chartHandle} onClearDrawings={barProps.onClearDrawings}
            accountId={prefs.simAccountId} onAccountId={(simAccountId) => update({ simAccountId })}
            onSimPositions={setSimPositions} onSimOrders={setSimOrders} simSignal={simSignal}
            measureLot={prefs.measureLot} onMeasureLot={(measureLot) => update({ measureLot })}
            measureLots={prefs.measureLots} onMeasureLots={(measureLots) => update({ measureLots })}
            fees={fees}
            method={method} methodShown={prefs.method} onMethodShown={(m) => update({ method: m })}
            onAddIndicators={(l) => update({ indicators: [...prefs.indicators, ...l] })}
            zoneSettings={prefs.zones} onZoneSettings={(z) => update({ zones: z })} zones={zones}
            onClose={() => update({ toolbox: false })}
          />
        )}
        </div>
      </main>
      <aside className="sidebar">
        <div className="tabs">
          <button className={prefs.tab === 'watchlist' ? 'on' : ''} onClick={() => update({ tab: 'watchlist' })}>Watchlist</button>
          <button className={prefs.tab === 'trends' ? 'on' : ''} onClick={() => update({ tab: 'trends' })}>Tendances</button>
          <button className={prefs.tab === 'strategies' ? 'on' : ''} onClick={() => update({ tab: 'strategies' })}>Stratégies</button>
        </div>
        {prefs.tab === 'trends' ? (
          <TrendsPanel selected={prefs.symbol} trendTfs={trendTfs} onSelect={(symbol) => update({ symbol })} onError={onError} />
        ) : prefs.tab === 'watchlist' ? (
          <Sidebar selected={prefs.symbol} onSelect={(symbol) => update({ symbol })} onError={onError}
                   status={status.collector ?? null} />
        ) : (
          <StrategiesPanel
            symbol={prefs.symbol}
            tf={prefs.tf}
            timeframes={timeframes}
            hiddenSignals={prefs.hiddenSignals} onHiddenSignals={(hiddenSignals) => update({ hiddenSignals })}
            showTrades={prefs.showTrades}
            engineAlive={status.engine ? Boolean(status.engine.alive) : null}
            onFocus={(symbol, tf) => update({ symbol, tf })}
            onOverlay={setOverlay}
            onError={onError}
          />
        )}
      </aside>
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
