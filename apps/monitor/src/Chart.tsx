import { useEffect, useRef, useState } from 'react'
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesType,
  type LineWidth,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { DrawingManager, buildNewDrawing, type Drawing, type DrawingKind } from 'lightweight-charts-drawing'
import {
  api, LiveFeed, type BacktestTrade, type Candle, type LiveMessage, type SimOrder, type SimPosition, type Timeframe, type Trade, type TrendSeries, type NewsEvent,
} from './api'
import { indicatorDef, shownOnTf, type IndicatorInstance } from './indicators'
import { forTf, tvInterval, type WithTfs } from './drawingVis'
import { MEASURE_KINDS, pipSize, tradeCalc, usd, type FeeModel } from './instruments'
import { computeSignals, signalsAt, signalToolDef, type SignalInstance, type SignalResult } from './signals'
import { TradeLinesPrimitive, type TradeSegment } from './tradeLines'
import { AI_READY_EVENT, setAiContext } from './aiClient'
import { invertBars, projectionStats, type ProjectionInstance, type ProjectionStats } from './projection'
import { ZonesPrimitive, detectZones, type Zone, type ZoneSettings } from './zones'

/** commandes de la boîte à outils sur les objets dessinés */
export interface ChartHandle {
  removeDrawing: (id: string) => void
  setDrawingHidden: (id: string, hidden: boolean) => void
  selectDrawing: (id: string) => void
  freezeZone: (z: Zone) => void
  /** UT (secondes) où l'objet est affiché ; null = toutes */
  setDrawingTfs: (id: string, tfs: number[] | null) => void
  /** relecture (backtest) : afficher l'historique jusqu'à la bougie `cur` de la source */
  replayTo?: (cur: number, full?: boolean) => void
  /** relecture : cadrer le graphique sur une période */
  showRange?: (from: number, to: number) => void
}

/** ce que le backtest ajoute au graphique à l'heure T : trades de la stratégie testée, solde, trade en cours */
export interface ReplayDecor {
  markers: SeriesMarker<Time>[]
  segments: TradeSegment[]
  lines: { price: number; color: string; title: string; dotted?: boolean }[]
}
/** source de la relecture : toutes les bougies chargées, la bougie affichée et le décor du backtest */
export interface ReplaySource {
  id: number                       // change à chaque lancement
  symbol: string
  tf: number
  bars: Candle[]
  cur: number                      // dernière bougie affichée (-1 = rien)
  decor: (T: number) => ReplayDecor
  /** courbes du compte, une valeur par bougie à partir de `start` : capital (solde + latent) et solde réalisé */
  curve?: { start: number; capital: number[]; balance: number[] }
}

interface Props {
  symbol: string
  tf: number
  tfLabel: string
  tool: DrawingKind | null
  magnet: boolean
  hiddenSignals: number[]           // stratégies du moteur dont les trades ne sont pas affichés
  signalTools: SignalInstance[]     // outils de signaux (onglet Signaux)
  onToolSignals?: (r: SignalResult[]) => void
  projections: ProjectionInstance[]   // autres actifs superposés (onglet Projection)
  onProjectionStats?: (s: ProjectionStats[]) => void
  clearToken: number
  overlay: { label: string; symbol: string; tf: number; trades: BacktestTrade[] } | null
  showTrades: boolean
  trendBand: boolean
  trendTfs: Timeframe[]
  indicators: IndicatorInstance[]
  simPositions: SimPosition[]
  news: NewsEvent[]                 // annonces économiques à marquer (déjà filtrées par devise / impact)
  simOrders: SimOrder[]
  zones: ZoneSettings
  onZones?: (z: Zone[]) => void
  onSelection?: (ids: readonly string[]) => void
  handle?: { current: ChartHandle | null }
  measureLot: number
  measureLots: Record<string, number>
  fees: FeeModel | null
  onDrawings?: (list: readonly Drawing[]) => void
  onPrice?: (price: number) => void
  onSim?: () => void
  onToolDone: () => void
  onLive: (connected: boolean) => void
  onError: (e: unknown) => void
  /** relecture d'un backtest : le graphique n'affiche que les bougies déjà jouées, sans flux temps réel ; dessins à part */
  replay?: ReplaySource | null
}

const t = (s: number) => s as UTCTimestamp
/** dessins de la relecture : rangés à part de ceux du graphique réel (ils seraient tracés « dans le futur ») */
const drawKeyOf = (symbol: string, replay: boolean) => (replay ? `backtest:${symbol}` : symbol)

export default function Chart(p: Props) {
  const box = useRef<HTMLDivElement>(null)
  const chart = useRef<IChartApi | null>(null)
  const series = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  const newsSeries = useRef<ISeriesApi<'Histogram'> | null>(null)
  const newsKey = useRef('')
  const indSeries = useRef<{ key: string; series: ISeriesApi<SeriesType>[] }>({ key: '', series: [] })
  const indFrame = useRef(0)
  const priceDec = useRef(0)                      // précision appliquée à l'axe des prix
  const derivedTimer = useRef<number | undefined>(undefined)
  const derivedLast = useRef(0)
  const priceEmit = useRef(0)
  const posLines = useRef<IPriceLine[]>([])
  const zonesPrim = useRef<ZonesPrimitive | null>(null)
  const zonesKey = useRef('')
  const signalsKey = useRef('')
  const projData = useRef<Map<string, Candle[]>>(new Map())            // `${actif}|${UT}` -> bougies de l'actif projeté
  const projSeries = useRef<Map<string, { key: string; s: ISeriesApi<SeriesType> }>>(new Map())
  const projStatsKey = useRef('')
  const selectedIds = useRef<readonly string[]>([])     // objets sélectionnés (les mesures n'affichent leurs chiffres qu'au clic)
  const drawings = useRef<DrawingManager | null>(null)
  const feed = useRef<LiveFeed | null>(null)
  const bars = useRef<Candle[]>([])
  const trades = useRef<Map<number, Trade>>(new Map())
  const trendData = useRef<TrendSeries | null>(null)
  const band = useRef<HTMLCanvasElement>(null)
  const bandFrame = useRef(0)
  // gen : numéro du chargement en cours (incrémenté à chaque changement d'actif / d'UT) ; ready : bougies initiales reçues
  const view = useRef({ symbol: p.symbol, tf: p.tf, loading: false, exhausted: false, importing: false, gen: 0, ready: false, drawKey: p.symbol, replay: false })
  const replaySigs = useRef<Map<string, SignalResult | null>>(new Map())   // relecture : outils calculés une fois sur toute la période
  const replayLines = useRef<IPriceLine[]>([])
  const segs = useRef<TradeLinesPrimitive | null>(null)
  const equity = useRef<ISeriesApi<'Line'> | null>(null)       // capital (solde + latent), bougie par bougie
  const realized = useRef<ISeriesApi<'Line'> | null>(null)     // solde réalisé (trades clôturés)
  const replayTimer = useRef<number | undefined>(undefined)
  const latest = useRef(p)
  latest.current = p
  const [legend, setLegend] = useState<Candle | null>(null)
  const [count, setCount] = useState(0)

  // ---- création du graphique (une seule fois) ------------------------------
  useEffect(() => {
    const c = createChart(box.current!, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: '#131722' }, textColor: '#d1d4dc', fontSize: 12 },
      grid: { vertLines: { color: '#1e222d' }, horzLines: { color: '#1e222d' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#2a2e39' },
      timeScale: { borderColor: '#2a2e39', timeVisible: true, secondsVisible: false, rightOffset: 8 },
    })
    // annonces économiques : barres verticales pleine hauteur, sur une échelle invisible, dessinées DERRIÈRE les bougies
    newsSeries.current = c.addSeries(HistogramSeries, {
      priceScaleId: 'news', lastValueVisible: false, priceLineVisible: false, base: 0,
      priceFormat: { type: 'price', precision: 0, minMove: 1 },
    })
    c.priceScale('news').applyOptions({ visible: false, scaleMargins: { top: 0, bottom: 0 } })
    const s = c.addSeries(CandlestickSeries, {
      upColor: '#26a69a', downColor: '#ef5350', wickUpColor: '#26a69a', wickDownColor: '#ef5350',
      borderVisible: false,
    })
    chart.current = c
    series.current = s
    markers.current = createSeriesMarkers(s, [])
    zonesPrim.current = new ZonesPrimitive()
    s.attachPrimitive(zonesPrim.current)
    segs.current = new TradeLinesPrimitive()
    s.attachPrimitive(segs.current)

    const dm = new DrawingManager(c, s, { magnet: 'weak', formatLabel: measureLabel })
    drawings.current = dm
    let saveTimer: number | undefined
    dm.on('change', () => {
      if (view.current.importing) return
      window.clearTimeout(saveTimer)
      const sym = view.current.drawKey
      saveTimer = window.setTimeout(() => {
        api.saveDrawings(sym, dm.exportJSON()).catch(latest.current.onError)
      }, 600)
    })
    dm.on('tool', (kind) => { if (kind === null) latest.current.onToolDone() })
    dm.on('change', () => latest.current.onDrawings?.(dm.drawings()))
    dm.on('selection', (ids) => {
      selectedIds.current = ids
      syncMeasureLabels()
      dm.setFormatLabel(measureLabel)          // redessiner les étiquettes : chiffres affichés ou masqués
      latest.current.onSelection?.(ids)
    })
    if (latest.current.handle) {
      latest.current.handle.current = {
        removeDrawing: (id) => dm.remove(id),
        setDrawingHidden: (id, hidden) => dm.setHidden(id, hidden),
        selectDrawing: (id) => dm.select([id]),
        setDrawingTfs: (id, tfs) => {
          const d = dm.drawings().find((x) => x.id === id) as WithTfs | undefined
          if (!d) return
          const { tfs: _old, ...rest } = d
          void _old
          dm.update(forTf((tfs && tfs.length ? { ...rest, tfs } : rest) as WithTfs, view.current.tf))
        },
        replayTo: (cur, full) => replayTo(cur, full),
        showRange: (from, to) => c.timeScale().setVisibleRange({ from: t(from), to: t(to) }),
        freezeZone: (z) => {
          const last = bars.current[bars.current.length - 1]?.time ?? z.last
          const nd = buildNewDrawing('rectangle', [{ time: t(z.first), price: z.high }, { time: t(last), price: z.low }])
          if (nd) dm.add(nd)
        },
      }
    }

    c.subscribeCrosshairMove((param) => {
      const d = param.seriesData.get(s) as Candle | undefined
      // la bougie d'origine (avec son volume), retrouvée par son heure
      const full = d ? findBar(Number(d.time)) : undefined
      setLegend(full ?? d ?? bars.current[bars.current.length - 1] ?? null)
    })

    // Charger plus d'historique quand on fait défiler vers la gauche
    c.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      const v = view.current
      // pas avant la fin du chargement initial : sinon un tick arrivé entre-temps (1 seule bougie à l'écran) déclenchait
      // ce chargement, et ses bougies étaient ensuite recollées devant les bougies chargées → doublons, désordre,
      // « Value is null » et bougies perdues
      if (!range || range.from > 30 || !v.ready || v.loading || v.exhausted || !bars.current.length) return
      v.loading = true
      const { gen } = v
      const first = bars.current[0].time
      api.candles(v.symbol, v.tf, first)
        .then((got) => {
          if (gen !== view.current.gen || bars.current[0]?.time !== first) return     // vue changée entre-temps
          const older = cleanBars(got).filter((b) => b.time < first)
          if (!older.length) { v.exhausted = true; return }
          bars.current = [...older, ...bars.current]
          s.setData(bars.current.map((b) => ({ ...b, time: t(b.time) })))
          redrawMarkers()
          renderIndicators()
          renderProjections()
          setCount(bars.current.length)
          loadTrends(bars.current[0].time)
        })
        .catch(latest.current.onError)
        .finally(() => { v.loading = false })
    })

    c.timeScale().subscribeVisibleLogicalRangeChange(scheduleBand)
    const ro = new ResizeObserver(scheduleBand)
    ro.observe(box.current!)

    feed.current = new LiveFeed(onLive, (ok) => latest.current.onLive(ok))

    return () => {
      ro.disconnect()
      feed.current?.close()
      dm.destroy()
      c.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function findBar(time: number): Candle | undefined {
    const b = bars.current
    let lo = 0, hi = b.length - 1
    while (lo <= hi) {
      const m = (lo + hi) >> 1
      if (b[m].time === time) return b[m]
      if (b[m].time < time) lo = m + 1; else hi = m - 1
    }
    return undefined
  }

  /** Bougies triées par date, sans doublon (la dernière version d'une bougie l'emporte). lightweight-charts ne le
   *  vérifie pas en production : des données en désordre faisaient planter le dessin plus tard (« Value is null »). */
  function cleanBars(list: Candle[]): Candle[] {
    let ok = true
    for (let i = 1; i < list.length && ok; i++) ok = list[i].time > list[i - 1].time
    if (ok) return list
    const byTime = new Map<number, Candle>()
    for (const b of list) byTime.set(b.time, b)
    return [...byTime.values()].sort((a, b) => a.time - b.time)
  }

  // ---- temps réel ----------------------------------------------------------
  function onLive(m: LiveMessage) {
    const v = view.current
    if (v.replay) return                          // relecture : aucun flux temps réel
    if (m.type === 'sim') { latest.current.onSim?.(); return }
    if (m.type === 'tick' && m.symbol === v.symbol) {
      const now = performance.now()
      if (now - priceEmit.current > 250) { priceEmit.current = now; latest.current.onPrice?.(m.price) }
    }
    if (m.type === 'trade' && m.symbol === v.symbol) {
      trades.current.set(m.trade.id, m.trade)
      redrawMarkers()
      return
    }
    // pendant le chargement initial, ignorer les bougies en direct : les bougies chargées les contiennent déjà
    if (m.type !== 'candle' || m.symbol !== v.symbol || m.tf !== v.tf || !v.ready || !series.current) return
    const b = bars.current
    const last = b[b.length - 1]
    if (last && m.candle.time < last.time) return
    if (last && m.candle.time === last.time) b[b.length - 1] = m.candle
    else b.push(m.candle)
    series.current.update({ ...m.candle, time: t(m.candle.time) })
    scheduleDerived()
    scheduleBand()
    setLegend((cur) => (cur && cur.time !== m.candle.time ? cur : m.candle))
  }

  // ---- changement d'actif ou d'unité de temps --------------------------------
  useEffect(() => {
    const v = view.current
    const rp = p.replay ?? null
    v.symbol = p.symbol
    v.tf = p.tf
    v.replay = rp != null
    v.drawKey = drawKeyOf(p.symbol, v.replay)
    v.exhausted = v.replay                        // relecture : pas d'historique plus ancien à charger
    replaySigs.current = new Map()
    v.gen += 1
    v.ready = false
    v.loading = false
    const gen = v.gen
    bars.current = []
    trades.current = new Map()
    trendData.current = null
    // tout vider ensemble : des lignes (stratégies, indicateurs) gardant les dates de l'ancienne unité de temps pendant
    // le chargement faisaient planter lightweight-charts au survol de la souris (« Value is null »)
    window.clearTimeout(derivedTimer.current); derivedTimer.current = undefined
    indSeries.current.series.forEach((x) => x.setData([]))
    projSeries.current.forEach((e) => e.s.setData([]))
    markers.current?.setMarkers([])
    zonesPrim.current?.setZones([])
    series.current?.setData([])
    feed.current?.subscribe(p.symbol, p.tf)
    drawings.current?.setInterval(tvInterval(p.tf))
    let cancelled = false

    const source = rp ? Promise.resolve([] as Candle[]) : api.candles(p.symbol, p.tf)
    Promise.all([source, api.drawings(v.drawKey)])
      .then(([candles, saved]) => {
        if (cancelled || gen !== v.gen || !series.current) return
        // relecture : les bougies déjà jouées au moment où le chargement se termine
        if (rp) { const src = latest.current.replay ?? rp; candles = src.bars.slice(0, src.cur + 1) }
        candles = cleanBars(candles)
        bars.current = candles
        // précision de l'axe des prix adaptée à l'actif (ex. 5 décimales pour EUR/USD, 3 pour USD/JPY)
        // (données d'abord : modifier les options d'une série vide pendant que la souris survole le graphique
        //  provoquait l'erreur « Value is null » de lightweight-charts au changement d'unité de temps)
        series.current.setData(candles.map((b) => ({ ...b, time: t(b.time) })))
        const dec = Math.min(8, Math.max(2, ...candles.slice(-200).map((b) => (String(b.close).split('.')[1] ?? '').length)))
        if (candles.length && dec !== priceDec.current) {
          priceDec.current = dec
          series.current.applyOptions({ priceFormat: { type: 'price', precision: dec, minMove: 10 ** -dec } })
        }
        chart.current?.timeScale().scrollToRealTime()
        // prêt seulement après le retour à droite : l'ancienne position (défilée à gauche) aurait relancé un
        // chargement d'historique inutile
        requestAnimationFrame(() => { if (gen === v.gen) v.ready = true })
        setLegend(candles[candles.length - 1] ?? null)
        setCount(candles.length)
        redrawMarkers()
        renderIndicators()
        loadProjections()
        applyDecor()
        applyCurve(null)
        if (candles.length) latest.current.onPrice?.(candles[candles.length - 1].close)
        if (rp && rp.bars.length) loadTrends(rp.bars[0].time)
        else if (candles.length) loadTrends(candles[0].time)
        if (candles.length && !rp) {
          api.trades({ symbol: p.symbol, since: candles[0].time, limit: 2000 }).then((ts) => {
            if (cancelled) return
            trades.current = new Map(ts.map((t) => [t.id, t]))
            redrawMarkers()
          }).catch(p.onError)
        }
        const dm = drawings.current!
        v.importing = true
        try {
          dm.clear()
          dm.importJSON(JSON.stringify(((saved ?? []) as WithTfs[]).map((d) => forTf(d, v.tf))))
          selectedIds.current = []
          syncMeasureLabels()                 // anciennes mesures : chiffres masqués au repos
        } finally {
          v.importing = false
        }
        latest.current.onDrawings?.(dm.drawings())
      })
      .catch((e) => { if (!cancelled) p.onError(e) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.symbol, p.tf, p.replay?.id ?? 0])

  // ---- relecture (backtest) ---------------------------------------------------------
  /** affiche l'historique de la source jusqu'à la bougie `cur` ; le reste (indicateurs, zones…) suit 4 fois par seconde */
  function replayTo(cur: number, full = false) {
    const src = latest.current.replay, s = series.current, v = view.current
    if (!src || !s || !v.replay || !v.ready) return       // pas encore chargé : le chargement prendra la bougie en cours
    cur = Math.min(src.bars.length - 1, cur)
    const prev = bars.current.length - 1
    const bar = (b: Candle) => ({ ...b, time: t(b.time) })
    if (full || cur < prev || cur - prev > 200 || prev < 0 || bars.current[prev]?.time !== src.bars[prev]?.time) {
      bars.current = src.bars.slice(0, cur + 1)
      s.setData(bars.current.map(bar))
      chart.current?.timeScale().scrollToRealTime()
    } else {
      for (let i = prev + 1; i <= cur; i++) { bars.current.push(src.bars[i]); s.update(bar(src.bars[i])) }
    }
    applyCurve(full || cur < prev || cur - prev > 200 || prev < 0 ? null : prev + 1)
    const last = bars.current[bars.current.length - 1] ?? null
    setLegend(last)
    setCount(bars.current.length)
    if (last) latest.current.onPrice?.(last.close)
    redrawMarkers()
    applyDecor()
    scheduleBand()
    if (replayTimer.current === undefined) {
      replayTimer.current = window.setTimeout(() => { replayTimer.current = undefined; renderIndicators(); renderProjections() }, 250)
    }
  }
  useEffect(() => () => window.clearTimeout(replayTimer.current), [])

  /** décor du backtest : lignes des trades, solde, niveaux du trade en cours */
  function applyDecor() {
    const src = latest.current.replay, s = series.current
    const T = bars.current[bars.current.length - 1]?.time
    const d = src && T != null && view.current.replay ? src.decor(T) : null
    segs.current?.setSegments(d?.segments ?? [])
    if (s) {
      replayLines.current.forEach((l) => s.removePriceLine(l))
      replayLines.current = (d?.lines ?? []).map((l) => s.createPriceLine({ price: l.price, color: l.color, lineWidth: 1,
        lineStyle: l.dotted ? LineStyle.Dotted : LineStyle.Dashed, axisLabelVisible: true, title: l.title }))
    }
  }

  /** courbes du compte jusqu'à la bougie affichée ; `from` = première bougie à ajouter (null = tout redessiner) */
  function applyCurve(from: number | null) {
    const cv = view.current.replay ? latest.current.replay?.curve : undefined
    const src = latest.current.replay
    if (!equity.current || !realized.current) return
    if (!cv || !src) { equity.current.setData([]); realized.current.setData([]); return }
    const last = bars.current.length - 1
    const pt = (arr: number[], i: number) => ({ time: t(src.bars[i].time), value: arr[i - cv.start] })
    if (from == null) {
      const idx: number[] = []
      for (let i = cv.start; i <= last && i - cv.start < cv.capital.length; i++) idx.push(i)
      equity.current.setData(idx.map((i) => pt(cv.capital, i)))
      realized.current.setData(idx.map((i) => pt(cv.balance, i)))
    } else {
      for (let i = Math.max(from, cv.start); i <= last && i - cv.start < cv.capital.length; i++) {
        equity.current.update(pt(cv.capital, i)); realized.current.update(pt(cv.balance, i))
      }
    }
  }

  // ---- bande de tendance multi-timeframe ------------------------------------------
  function loadTrends(since?: number) {
    const v = view.current
    if (!latest.current.trendBand) { scheduleBand(); return }
    const sym = v.symbol
    api.trends(sym, since ?? bars.current[0]?.time).then((d) => {
      if (sym !== view.current.symbol) return
      trendData.current = d
      scheduleBand()
    }).catch(latest.current.onError)
  }

  useEffect(() => {
    chart.current?.priceScale('right').applyOptions({
      scaleMargins: { top: 0.08, bottom: p.trendBand ? 0.22 : 0.08 },
    })
    loadTrends()
    if (!p.trendBand) return
    const id = window.setInterval(() => loadTrends(), 60_000)
    return () => window.clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.trendBand, p.symbol, p.tf])

  function scheduleBand() {
    cancelAnimationFrame(bandFrame.current)
    bandFrame.current = requestAnimationFrame(drawBand)
  }

  function drawBand() {
    const c = chart.current, cv = band.current, el = box.current
    const L = latest.current
    if (!c || !cv || !el) return
    const data = trendData.current
    const show = L.trendBand && !!data && bars.current.length > 0
    cv.style.display = show ? 'block' : 'none'
    if (!show || !data) return
    const ts = c.timeScale()
    const tfs = [...data.tfs].sort((a, b) => b - a)
    const rowH = 7, gap = 2, labelW = 34
    const rows = tfs.length + 1
    const W = Math.max(0, el.clientWidth - c.priceScale('right').width())
    const H = rows * (rowH + gap) + gap
    const dpr = window.devicePixelRatio || 1
    // en bas du panneau principal (au-dessus du logo TradingView et des panneaux d'indicateurs)
    const mainH = c.panes()[0]?.getHeight() ?? el.clientHeight - ts.height()
    const extraPanes = c.panes().length > 1
    cv.style.bottom = 'auto'
    cv.style.top = `${Math.max(0, mainH - H - (extraPanes ? 4 : 34))}px`
    cv.style.width = `${W}px`
    cv.style.height = `${H}px`
    cv.width = Math.round(W * dpr)
    cv.height = Math.round(H * dpr)
    const ctx = cv.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)
    ctx.fillStyle = 'rgba(19, 23, 34, 0.85)'
    ctx.fillRect(0, 0, W, H)

    // état en vigueur à l'instant t = dernière bougie clôturée de chaque unité de temps
    const series = tfs.map((tf) => {
      const arr = data.states[String(tf)] ?? []
      return { tf, closes: arr.map((x) => x[0] + tf), arr }
    })
    const at = (k: number, t: number) => {
      const { closes, arr } = series[k]
      let lo = 0, hi = closes.length - 1, idx = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (closes[mid] <= t) { idx = mid; lo = mid + 1 } else hi = mid - 1
      }
      return idx >= 0 ? arr[idx] : null
    }
    const range = ts.getVisibleLogicalRange()
    if (!range) return
    const b = bars.current
    const tf = view.current.tf
    const spacing = Math.max(1, ts.options().barSpacing)
    const color = (state: number, strength: number) => {
      const a = (0.35 + 0.65 * Math.min(100, strength) / 100).toFixed(2)
      return state > 0 ? `rgba(38,166,154,${a})` : state < 0 ? `rgba(239,83,80,${a})` : 'rgba(120,123,134,0.35)'
    }
    for (let i = Math.max(0, Math.floor(range.from)); i <= Math.min(b.length - 1, Math.ceil(range.to)); i++) {
      const x = ts.logicalToCoordinate(i as never)
      if (x == null) continue
      const tClose = b[i].time + tf
      const st = series.map((_, k) => at(k, tClose))
      st.forEach((s, k) => {
        if (!s) return
        ctx.fillStyle = color(s[1], s[2])
        ctx.fillRect(x - spacing / 2, gap + k * (rowH + gap), spacing + 0.5, rowH)
      })
      if (st.every((s) => s && s[1] === 1) || st.every((s) => s && s[1] === -1)) {
        ctx.fillStyle = st[0]![1] > 0 ? '#26a69a' : '#ef5350'
        ctx.fillRect(x - spacing / 2, gap + tfs.length * (rowH + gap), spacing + 0.5, rowH)
      }
    }
    // étiquettes
    ctx.fillStyle = 'rgba(19, 23, 34, 0.9)'
    ctx.fillRect(0, 0, labelW, H)
    ctx.font = '9px sans-serif'
    ctx.fillStyle = '#9598a1'
    ctx.textBaseline = 'middle'
    const label = (tf: number) => L.trendTfs.find((x) => x.tf === tf)?.label ?? `${tf / 60}m`
    tfs.forEach((tf, k) => ctx.fillText(label(tf), 4, gap + k * (rowH + gap) + rowH / 2))
    ctx.fillText('Align.', 4, gap + tfs.length * (rowH + gap) + rowH / 2)
  }

  // ---- mesures de gain : l'étiquette de prix affiche aussi le gain en $ pour le lot choisi
  /** Mesures de gain : l'étiquette (chiffres + cadre) n'est affichée que pour la mesure sélectionnée. */
  function syncMeasureLabels() {
    const dm = drawings.current
    if (!dm) return
    for (const d of dm.drawings()) {
      if (!MEASURE_KINDS.has(d.kind)) continue
      const on = selectedIds.current.includes(d.id)
      if ((d.style.showPriceRange ?? true) === on && (d.style.showBarsRange ?? true) === on && (d.style.showDateTimeRange ?? true) === on) continue
      dm.update({ ...d, style: { ...d.style, showPriceRange: on, showPercentPriceRange: on, showPipsPriceRange: on,
                                  showBarsRange: on, showDateTimeRange: on, showVolume: false } })
    }
  }

  function measureLabel(label: { id: string; text: string; kind: string; drawingId: string; price0?: number; price1?: number }) {
    if (!MEASURE_KINDS.has(label.kind)) return undefined
    // au repos, une mesure n'affiche aucun chiffre : seulement quand on clique dessus (sélection)
    if (!selectedIds.current.includes(label.drawingId)) return ''
    if (label.id !== 'price-range' || label.price0 == null || label.price1 == null) return undefined
    const L = latest.current
    const lots = L.measureLots[label.drawingId] ?? L.measureLot
    const c = tradeCalc(view.current.symbol, label.price0, label.price1, lots, L.fees ?? undefined)
    const net = label.price1 >= label.price0 ? c.netBuy : c.netSell
    return `${label.text}  ·  ${lots} lot : ${usd(Math.abs(c.gross))} (net ${usd(net)})`
  }
  useEffect(() => { drawings.current?.setFormatLabel(measureLabel) }, [p.measureLot, p.measureLots, p.fees, p.symbol]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- indicateurs -------------------------------------------------------------
  useEffect(() => { renderIndicators() }, [p.indicators]) // eslint-disable-line react-hooks/exhaustive-deps
  // les réseaux IA s'entraînent dans un Web Worker : redessiner quand un résultat arrive
  useEffect(() => {
    const on = () => { replaySigs.current = new Map(); redrawMarkers(); renderIndicators() }
    window.addEventListener(AI_READY_EVENT, on)
    return () => window.removeEventListener(AI_READY_EVENT, on)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  /** stratégies, indicateurs et zones recalculés au plus une fois par seconde pendant le flux temps réel
   *  (les recalculer à chaque tick sur des milliers de bougies bloquait le navigateur plusieurs secondes) */
  function scheduleDerived() {
    if (derivedTimer.current !== undefined) return
    const wait = Math.max(0, 1000 - (performance.now() - derivedLast.current))
    derivedTimer.current = window.setTimeout(() => {
      derivedTimer.current = undefined
      derivedLast.current = performance.now()
      cancelAnimationFrame(indFrame.current)
      indFrame.current = requestAnimationFrame(() => { redrawMarkers(); renderIndicators(); renderProjections() })
    }, wait)
  }
  useEffect(() => () => window.clearTimeout(derivedTimer.current), [])

  function renderZones() {
    const L = latest.current
    const z = L.zones.enabled ? detectZones(bars.current, L.zones) : []
    zonesPrim.current?.setZones(z)
    const key = JSON.stringify(z.map((x) => [x.low.toPrecision(6), x.high.toPrecision(6), x.touches, x.kind]))
    if (key !== zonesKey.current) { zonesKey.current = key; L.onZones?.(z) }
  }
  useEffect(() => { renderZones() }, [p.zones]) // eslint-disable-line react-hooks/exhaustive-deps

  /** annonces : une barre par bougie qui contient au moins une annonce (couleur de l'impact le plus fort).
   *  Seulement sur des bougies existantes : une heure sans bougie ajouterait une case à l'axe du temps. */
  function renderNews() {
    const ns = newsSeries.current
    if (!ns) return
    const tf = view.current.tf, b = bars.current
    const list = latest.current.news
    const key = `${view.current.symbol}|${tf}|${b[0]?.time}|${b[b.length - 1]?.time}|${list.map((x) => x.id).join(',')}`
    if (key === newsKey.current) return
    newsKey.current = key
    const rank = { holiday: 0, low: 1, medium: 2, high: 3 } as const
    const best = new Map<number, number>()
    for (const e of list) {
      const k = e.time - (e.time % tf)
      if (!findBar(k)) continue
      best.set(k, Math.max(best.get(k) ?? 0, rank[e.impact]))
    }
    const col = ['#9598a133', '#9598a14d', '#ffa72659', '#ef535066']
    ns.setData([...best.entries()].sort((x, y) => x[0] - y[0]).map(([k, r]) => ({ time: t(k), value: 1, color: col[r] })))
  }
  useEffect(() => { newsKey.current = ''; renderNews() }, [p.news]) // eslint-disable-line react-hooks/exhaustive-deps

  function renderIndicators() {
    setAiContext(view.current.symbol, view.current.tf)
    renderZones()
    renderNews()
    const c = chart.current
    if (!c) return
    const list = latest.current.indicators.filter((i) => i.visible && indicatorDef(i.id) && shownOnTf(i.tfs, view.current.tf))
    const key = JSON.stringify([view.current.replay, !!latest.current.replay?.curve, list.map((i) => [i.uid, i.id, i.params, i.colors])])
    const outs = list.map((i) => ({ i, def: indicatorDef(i.id)!, out: indicatorDef(i.id)!.compute(bars.current, i.params, i.colors) }))
    if (key !== indSeries.current.key) {
      indSeries.current.series.forEach((x) => c.removeSeries(x))
      const created: ISeriesApi<SeriesType>[] = []
      let pane = 0
      for (const { def, out } of outs) {
        const idx = def.placement === 'overlay' ? 0 : ++pane
        // précision adaptée à l'amplitude des valeurs (MACD/ATR en forex : 5 décimales ; RSI : 2)
        const mx = Math.max(0, ...out.lines.flatMap((l) => l.data.slice(-300).map((d) => Math.abs(d.value))))
        const dec = out.precision != null ? out.precision : def.placement === 'overlay' ? Math.max(2, (series.current?.options().priceFormat as { precision?: number })?.precision ?? 2)
          : mx < 0.01 ? 6 : mx < 1 ? 5 : mx < 100 ? 2 : 1
        const priceFormat = { type: 'price' as const, precision: dec, minMove: 10 ** -dec }
        out.lines.forEach((l, k) => {
          const opts = { color: l.color, priceLineVisible: false, lastValueVisible: true, priceFormat, title: k === 0 || def.placement === 'overlay' ? l.name : '' }
          const sr = l.kind === 'histogram'
            ? c.addSeries(HistogramSeries, opts, idx)
            : c.addSeries(LineSeries, { ...opts, lineWidth: (l.width ?? 1) as LineWidth, lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid, crosshairMarkerVisible: false }, idx)
          if (k === 0) {
            const lv = [...(out.levels ?? [])].sort((a, b) => a - b)
            lv.forEach((v, j) => sr.createPriceLine({
              price: v, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: '',
              color: lv.length < 2 || (j > 0 && j < lv.length - 1) ? '#9598a1' : j === 0 ? '#26a69acc' : '#ef5350cc',
            }))
          }
          created.push(sr)
        })
      }
      // relecture : courbe du solde du backtest dans le dernier panneau
      equity.current = null; realized.current = null
      if (view.current.replay && latest.current.replay?.curve) {   // relecture seule (sans stratégie) : pas de panneau de compte
        const pf = { type: 'price' as const, precision: 2, minMove: 0.01 }
        const ep = ++pane
        realized.current = c.addSeries(LineSeries, { color: '#9598a1', lineWidth: 1, lineStyle: LineStyle.Dashed, title: 'solde réalisé $',
                                                     priceLineVisible: false, crosshairMarkerVisible: false, priceFormat: pf }, ep)
        equity.current = c.addSeries(LineSeries, { color: '#f5c542', lineWidth: 2, title: 'capital $ (latent compris)', priceLineVisible: false, priceFormat: pf }, ep)
        created.push(realized.current, equity.current)
      }
      indSeries.current = { key, series: created }
      if (equity.current) applyCurve(null)
      c.panes().forEach((pn, k) => pn.setStretchFactor(k === 0 ? 4 : 1))   // panneaux d'indicateurs de taille égale
      scheduleBand()
    }
    let n = 0
    for (const { out } of outs) {
      for (const l of out.lines) {
        const sr = indSeries.current.series[n++]
        if (!sr) continue
        if (l.hideLabel !== undefined) sr.applyOptions({ lastValueVisible: !l.hideLabel, title: l.hideLabel ? '' : l.name })
        sr.setData(l.data.map((d) => ({ time: t(d.time), value: d.value, ...(d.color ? { color: d.color } : {}) })))
      }
    }
  }

  // ---- projection : autres actifs superposés -------------------------------------
  /** Charge les bougies des actifs projetés (même UT) ; `recent` : seulement les dernières, pour suivre le direct. */
  function loadProjections(recent = false) {
    const v = view.current
    const syms = [...new Set(latest.current.projections.filter((x) => x.visible && x.symbol !== v.symbol).map((x) => x.symbol))]
    for (const sym of syms) {
      const key = `${sym}|${v.tf}`, have = projData.current.get(key)
      if (have && !recent) continue
      if (!have && recent) continue
      const limit = have ? 10 : Math.min(5000, Math.max(1500, bars.current.length + 50))
      const tf = v.tf
      const src = latest.current.replay
      // relecture : les bougies de la période rejouée (jusqu'à sa fin), pas les plus récentes
      const before = v.replay && src?.bars.length ? src.bars[src.bars.length - 1].time + tf : undefined
      api.candles(sym, tf, before, v.replay ? 5000 : limit).then((got) => {
        const m = new Map((projData.current.get(key) ?? []).map((b) => [b.time, b]))
        for (const b of got) m.set(b.time, b)
        projData.current.set(key, [...m.values()].sort((a, b) => a.time - b.time))
        if (tf === view.current.tf) renderProjections()
      }).catch(latest.current.onError)
    }
    renderProjections()
  }

  function renderProjections() {
    const c = chart.current
    if (!c) return
    const v = view.current, L = latest.current
    const list = L.projections.filter((x) => x.visible && x.symbol !== v.symbol)
    const skey = (x: ProjectionInstance) => `${x.mode}|${x.scale}|${x.color}|${x.label}|${x.invert}`
    for (const [uid, e] of projSeries.current) {
      const x = list.find((y) => y.uid === uid)
      if (!x || skey(x) !== e.key) { c.removeSeries(e.s); projSeries.current.delete(uid) }
    }
    // uniquement aux heures des bougies du graphique : pas de trous ajoutés quand un seul des deux marchés cote
    const times = new Set(bars.current.map((b) => b.time))
    const stats: ProjectionStats[] = []
    let left = false
    for (const x of list) {
      let e = projSeries.current.get(x.uid)
      if (!e) {
        const opts = { priceScaleId: x.scale === 'left' ? 'left' : x.uid, title: `${x.label}${x.invert ? ' (inversé)' : ''}`,
                       priceLineVisible: false, lastValueVisible: true }
        const sr = x.mode === 'candles'
          ? c.addSeries(CandlestickSeries, { ...opts, upColor: x.color, downColor: 'rgba(0,0,0,0)', borderVisible: true,
                                             borderUpColor: x.color, borderDownColor: x.color, wickUpColor: x.color, wickDownColor: x.color })
          : c.addSeries(LineSeries, { ...opts, color: x.color, lineWidth: 2, crosshairMarkerVisible: false })
        if (x.scale !== 'left') c.priceScale(x.uid).applyOptions({ scaleMargins: { top: 0.1, bottom: 0.1 } })
        e = { key: skey(x), s: sr }
        projSeries.current.set(x.uid, e)
      }
      if (x.scale === 'left') left = true
      const data = projData.current.get(`${x.symbol}|${v.tf}`)
      if (!data || !bars.current.length) { e.s.setData([]); continue }
      const shown = (x.invert ? invertBars(data) : data).filter((b) => times.has(b.time))
      const last = Math.abs(shown[shown.length - 1]?.close ?? 1)
      const dec = last < 10 ? 5 : last < 1000 ? 3 : 2
      e.s.applyOptions({ priceFormat: { type: 'price', precision: dec, minMove: 10 ** -dec } })
      // heures du graphique où l'actif projeté ne cote pas (ex. US 500 la nuit) : le segment qui enjambe
      // l'interruption est transparent, pour ne pas tracer un faux mouvement
      const idx = new Map(bars.current.map((b, i) => [b.time, i]))
      e.s.setData(shown.map((b, k) => {
        if (x.mode === 'candles') return { time: t(b.time), open: b.open, high: b.high, low: b.low, close: b.close }
        // la couleur d'un point s'applique au segment qui le suit
        const gap = k < shown.length - 1 && idx.get(shown[k + 1].time)! - idx.get(b.time)! > 1
        return gap ? { time: t(b.time), value: b.close, color: 'rgba(0,0,0,0)' } : { time: t(b.time), value: b.close }
      }))
      stats.push(projectionStats(x.uid, x.symbol, v.tf, bars.current, data, x.invert))
    }
    c.priceScale('left').applyOptions({ visible: left, borderColor: '#2a2e39' })
    const key = JSON.stringify(stats.map((s) => [s.uid, s.tf, s.n, s.r.toFixed(4)]))
    if (key !== projStatsKey.current) { projStatsKey.current = key; L.onProjectionStats?.(stats) }
  }

  useEffect(() => { loadProjections() }, [p.projections]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const id = window.setInterval(() => { if (!view.current.replay) loadProjections(true) }, 15_000)     // suivre le direct des actifs projetés
    return () => window.clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- positions simulées : lignes d'entrée / SL / TP ----------------------------
  useEffect(() => {
    const s = series.current
    if (!s) return
    posLines.current.forEach((l) => s.removePriceLine(l))
    posLines.current = []
    if (p.replay) return
    for (const o of p.simOrders) {
      if (o.status !== 'pending' || o.symbol !== view.current.symbol) continue
      posLines.current.push(s.createPriceLine({ price: o.price, color: o.side === 'buy' ? '#82a7ff' : '#ff9e57', lineWidth: 1,
        lineStyle: LineStyle.LargeDashed, axisLabelVisible: true, title: `${o.label} ${o.volume}` }))
    }
    for (const pos of p.simPositions) {
      if (pos.status !== 'open' || pos.symbol !== view.current.symbol) continue
      const buy = pos.side === 'buy'
      posLines.current.push(s.createPriceLine({ price: pos.entry_price, color: buy ? '#2962ff' : '#ff6d00', lineWidth: 1,
        lineStyle: LineStyle.Solid, axisLabelVisible: true, title: `${buy ? 'Achat' : 'Vente'} ${pos.volume}` }))
      if (pos.sl != null) posLines.current.push(s.createPriceLine({ price: pos.sl, color: '#ef5350', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'SL' }))
      if (pos.tp != null) posLines.current.push(s.createPriceLine({ price: pos.tp, color: '#26a69a', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'TP' }))
    }
    redrawMarkers()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.simPositions, p.simOrders])

  // ---- outils de dessin --------------------------------------------------------
  useEffect(() => { drawings.current?.setTool(p.tool) }, [p.tool])
  useEffect(() => { drawings.current?.setMagnet(p.magnet ? 'weak' : 'off') }, [p.magnet])
  useEffect(() => { if (p.clearToken) drawings.current?.clear() }, [p.clearToken])

  // ---- stratégies --------------------------------------------------------------
  useEffect(() => { redrawMarkers() }, [p.hiddenSignals, p.overlay, p.showTrades, p.signalTools]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Marqueurs : trades du moteur (sauf stratégies masquées), historique affiché à la demande, trades simulés. */
  function redrawMarkers() {
    if (!chart.current || !markers.current) return
    setAiContext(view.current.symbol, view.current.tf)
    const tf = view.current.tf
    const first = bars.current[0]?.time ?? 0
    const snap = (x: number) => x - (x % tf)      // un marqueur doit tomber sur une bougie
    const m: SeriesMarker<Time>[] = []

    const L = latest.current
    const replay = view.current.replay
    const T = bars.current[bars.current.length - 1]?.time ?? 0
    if (L.showTrades) {
      const colors = { open: '#2962ff', won: '#26a69a', lost: '#ef5350', error: '#787b86' }
      for (const tr of trades.current.values()) {
        if (tr.entry_time < first || (replay && tr.entry_time > T) || (tr.strategy_id != null && L.hiddenSignals.includes(tr.strategy_id))) continue
        const label = `${tr.mode === 'demo' ? 'D' : 'P'}${tr.profit != null ? ` ${tr.profit > 0 ? '+' : ''}${tr.profit.toFixed(2)}` : tr.status === 'error' ? ' ⚠' : ''}`
        m.push({
          time: t(snap(tr.entry_time)),
          position: tr.side === 'CALL' ? 'belowBar' : 'aboveBar',
          shape: tr.side === 'CALL' ? 'arrowUp' : 'arrowDown',
          color: colors[tr.status],
          text: label,
        })
      }
    }
    // outils de signaux : entrée (flèche) et sortie simulée (rond + pips)
    const results: SignalResult[] = []
    for (const s of L.signalTools) {
      const d = signalToolDef(s.id)
      if (!d || !s.visible || !shownOnTf(s.tfs, tf) || bars.current.length < 3) continue
      let r: SignalResult | null
      if (replay) {
        // relecture : calcul unique sur toute la période (outil causal), puis coupé à la bougie affichée
        const src = L.replay, key = JSON.stringify(s)
        if (!replaySigs.current.has(key)) replaySigs.current.set(key, src ? computeSignals(s, [...src.bars, src.bars[src.bars.length - 1]], pipSize(view.current.symbol), tf) : null)
        const full = replaySigs.current.get(key)
        const q = { ...Object.fromEntries(d.params.map((x) => [x.key, x.default])), ...s.params }
        r = full ? { ...signalsAt(full, T, q.cost ?? 0), bars: bars.current.length } : null
      } else r = computeSignals(s, bars.current, pipSize(view.current.symbol), tf)
      if (!r) continue
      results.push(r)
      for (const x of r.list) {
        const up = x.side === 'up'
        if (x.mark) {                                 // repère (signal recherché de l'UT supérieure)
          m.push({ time: t(x.time), position: up ? 'belowBar' : 'aboveBar', shape: 'square', color: up ? d.color.up : d.color.down, text: x.label ?? '' })
          continue
        }
        if (x.blocked) {                              // non pris (suppresseur) : gris, résultat entre parenthèses
          m.push({ time: t(x.time), position: up ? 'belowBar' : 'aboveBar', shape: up ? 'arrowUp' : 'arrowDown', color: '#787b86', text: `⛔ ${x.label ?? d.short}`, size: 0.8 })
          if (x.exit) m.push({ time: t(x.exit.time), position: up ? 'aboveBar' : 'belowBar', shape: 'circle', color: '#787b86', size: 0.6,
                               text: `(${x.exit.pips > 0 ? '+' : ''}${x.exit.pips.toFixed(0)})` })
          continue
        }
        m.push({ time: t(x.time), position: up ? 'belowBar' : 'aboveBar', shape: up ? 'arrowUp' : 'arrowDown',
                 color: up ? d.color.up : d.color.down, text: x.label ?? d.short })
        if (x.exit) {
          m.push({ time: t(x.exit.time), position: up ? 'aboveBar' : 'belowBar', shape: 'circle',
                   color: x.exit.pips > 0 ? '#26a69a' : '#ef5350', text: `${x.exit.pips > 0 ? '+' : ''}${x.exit.pips.toFixed(0)}` })
        }
      }
    }
    const key = `${view.current.symbol}|${tf}|${JSON.stringify(L.signalTools)}|` + results.map((r) => `${r.uid}:${r.bars}:${r.list.length}:${r.stats.trades}:${r.stats.open}:${r.stats.blocked.trades}:${r.list[r.list.length - 1]?.time ?? 0}`).join(',')
    if (key !== signalsKey.current) { signalsKey.current = key; L.onToolSignals?.(results) }
    if (replay && L.replay) m.push(...L.replay.decor(T).markers)     // trades de la stratégie testée
    if (!replay && L.overlay && L.overlay.symbol === view.current.symbol && L.overlay.tf === tf) {
      for (const bt of L.overlay.trades) {
        if (bt.time < first) continue
        m.push({
          time: t(snap(bt.time)),
          position: bt.side === 'CALL' ? 'belowBar' : 'aboveBar',
          shape: 'circle',
          color: bt.won ? '#26a69a' : '#ef5350',
          text: bt.won ? '✓' : '✗',
        })
      }
    }
    for (const pos of replay ? [] : L.simPositions) {
      if (pos.symbol !== view.current.symbol || pos.entry_time < first) continue
      const buy = pos.side === 'buy'
      m.push({ time: t(snap(pos.entry_time)), position: buy ? 'belowBar' : 'aboveBar', shape: buy ? 'arrowUp' : 'arrowDown',
               color: buy ? '#2962ff' : '#ff6d00', text: `S ${buy ? 'achat' : 'vente'}` })
      if (pos.status === 'closed' && pos.exit_time) {
        m.push({ time: t(snap(pos.exit_time)), position: 'inBar', shape: 'circle', color: (pos.pnl ?? 0) >= 0 ? '#26a69a' : '#ef5350',
                 text: `${(pos.pnl ?? 0) >= 0 ? '+' : ''}${(pos.pnl ?? 0).toFixed(2)}` })
      }
    }
    m.sort((a, b) => (a.time as number) - (b.time as number))
    markers.current.setMarkers(m)
  }

  const up = legend ? legend.close >= legend.open : true
  const legendNews = legend ? p.news.filter((e) => e.time - (e.time % p.tf) === legend.time) : []
  const fmt = (n: number) => n.toFixed(n >= 100 ? 2 : 5)
  return (
    <div className="chart-wrap">
      <div className="legend">
        <strong>{p.symbol}</strong> · {p.tfLabel}
        {legend && (
          <span className={up ? 'up' : 'down'}>
            {' '}O {fmt(legend.open)} H {fmt(legend.high)} L {fmt(legend.low)} C {fmt(legend.close)}
            {legend.volume != null ? <span className="muted"> V {legend.volume}</span> : null}
          </span>
        )}
        <span className="muted"> · {count} bougies</span>
      </div>
      {legendNews.length > 0 && (
        <div className="legend-news">
          {legendNews.map((e) => (
            <div key={e.id} className={`news-${e.impact}`}>
              {new Date(e.time * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} {e.currency} · {e.title}
              {e.forecast || e.previous ? <span className="muted"> (prévu {e.forecast ?? '—'}, précédent {e.previous ?? '—'})</span> : null}
            </div>
          ))}
        </div>
      )}
      <div ref={box} className="chart" />
      <canvas ref={band} className="trend-band" />
    </div>
  )
}
