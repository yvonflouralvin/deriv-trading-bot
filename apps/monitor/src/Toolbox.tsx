// Boîte à outils du graphique : indicateurs, objets dessinés, trading simulé.
// Le trading est SIMULÉ par le serveur (aucun ordre n'est envoyé à Deriv).

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Drawing, DrawingKind } from 'lightweight-charts-drawing'
import { api, type Timeframe, type CommissionMode, type OrderType, type SimAccount, type SimLedger, type SimOrder, type SimPosition, type SimSettings } from './api'
import NewsTab from './News'
import type { NewsPrefs } from './api'
import NumberField from './NumberField'
import SuppressorsEditor from './SuppressorsEditor'
import MoneyEditor from './MoneyEditor'
import LossOptEditor from './LossOptEditor'
import type { ChartHandle } from './Chart'
import { drawingTfs } from './drawingVis'
import { INDICATORS, aiParamsOf, indicatorDef, indicatorLabel, newIndicator, shownOnTf, type IndicatorInstance } from './indicators'
import AiExplorer from './AiExplorer'

// indicateurs IA : réglages fixes ajoutés au calcul serveur
const AI_FIXED: Record<string, Record<string, number>> = { ia: {}, ia_mtf: { mtf: 1 }, ia_range: { task: 1 }, ia_range_mtf: { task: 1, mtf: 1 } }
import { DERIV_FEES, MEASURE_KINDS, lotSize, pipSize, tradeCalc, usd, usdFactor, type FeeModel } from './instruments'
import type { Zone, ZoneSettings } from './zones'
import { SIGNAL_TOOLS, newSignalTool, signalToolDef, signalToolLabel, type SignalInstance, type SignalResult } from './signals'
import { corrText, leadText, newProjection, type ProjectionInstance, type ProjectionStats } from './projection'

export type ToolboxTab = 'watchlist' | 'trends' | 'strategies' | 'indicators' | 'signals' | 'projection' | 'news' | 'objects' | 'trading'
const TABS: { id: ToolboxTab; label: string }[] = [
  { id: 'watchlist', label: 'Watchlist' }, { id: 'trends', label: 'Tendances' }, { id: 'strategies', label: 'Stratégies' },
  { id: 'indicators', label: 'Indicateurs' }, { id: 'signals', label: 'Signaux' }, { id: 'projection', label: 'Projection' }, { id: 'news', label: 'News' }, { id: 'objects', label: 'Objets' }, { id: 'trading', label: 'Trading' },
]

// ---- outils de dessin proposés --------------------------------------------------
const OBJECT_TOOLS: { kind: DrawingKind; icon: string; label: string; group: string }[] = [
  { kind: 'date-and-price-range', icon: '$', label: 'Mesure de gain ($)', group: 'Calcul' },
  { kind: 'trend-line', icon: '╱', label: 'Ligne de tendance', group: 'Lignes' },
  { kind: 'ray', icon: '↗', label: 'Rayon', group: 'Lignes' },
  { kind: 'extended-line', icon: '⟷', label: 'Ligne étendue', group: 'Lignes' },
  { kind: 'horizontal-line', icon: '―', label: 'Ligne horizontale', group: 'Lignes' },
  { kind: 'horizontal-ray', icon: '⟶', label: 'Rayon horizontal', group: 'Lignes' },
  { kind: 'vertical-line', icon: '│', label: 'Ligne verticale', group: 'Lignes' },
  { kind: 'parallel-channel', icon: '⫽', label: 'Canal parallèle', group: 'Lignes' },
  { kind: 'arrow', icon: '➝', label: 'Flèche', group: 'Formes' },
  { kind: 'arrow-mark-up', icon: '▲', label: 'Flèche haut', group: 'Formes' },
  { kind: 'arrow-mark-down', icon: '▼', label: 'Flèche bas', group: 'Formes' },
  { kind: 'rectangle', icon: '▭', label: 'Rectangle', group: 'Formes' },
  { kind: 'circle', icon: '◯', label: 'Cercle', group: 'Formes' },
  { kind: 'ellipse', icon: '⬭', label: 'Ellipse', group: 'Formes' },
  { kind: 'triangle', icon: '△', label: 'Triangle', group: 'Formes' },
  { kind: 'brush', icon: '✎', label: 'Pinceau', group: 'Formes' },
  { kind: 'text', icon: 'T', label: 'Texte', group: 'Annotations' },
  { kind: 'callout', icon: '💬', label: 'Bulle', group: 'Annotations' },
  { kind: 'price-label', icon: '🏷', label: 'Étiquette de prix', group: 'Annotations' },
  { kind: 'flag-mark', icon: '⚑', label: 'Drapeau', group: 'Annotations' },
  { kind: 'fib-retracement', icon: 'ƒ', label: 'Retracement de Fibonacci', group: 'Mesures' },
  { kind: 'price-range', icon: '↕', label: 'Mesure de prix', group: 'Mesures' },
  { kind: 'date-range', icon: '↔', label: 'Mesure de durée', group: 'Mesures' },
  { kind: 'long-position', icon: '⬆', label: 'Position longue (projection)', group: 'Mesures' },
  { kind: 'short-position', icon: '⬇', label: 'Position courte (projection)', group: 'Mesures' },
]
const kindLabel = (k: string) => OBJECT_TOOLS.find((t) => t.kind === k)?.label ?? k


const money = (v: number | null | undefined) => (v == null ? '—' : `${v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`)
const fmtPx = (v: number | null | undefined) => (v == null ? '—' : v.toFixed(v >= 100 ? 3 : 5))
const errText = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e)
  const j = m.indexOf('{')
  if (j >= 0) { try { return JSON.parse(m.slice(j)).detail ?? m } catch { /* texte brut */ } }
  return m
}

interface Props {
  tab: ToolboxTab
  onTab: (t: ToolboxTab) => void
  symbol: string
  tf: number
  onTf: (tf: number) => void
  timeframes: Timeframe[]
  price: number | null
  indicators: IndicatorInstance[]
  onIndicators: (l: IndicatorInstance[]) => void
  tool: DrawingKind | null
  onTool: (k: DrawingKind | null) => void
  magnet: boolean
  onMagnet: (on: boolean) => void
  drawings: readonly Drawing[]
  chart: { current: ChartHandle | null }
  onClearDrawings: () => void
  accountId: number | null
  onAccountId: (id: number | null) => void
  onSimPositions: (p: SimPosition[]) => void
  onSimOrders: (o: SimOrder[]) => void
  simSignal: number
  newsPrefs: NewsPrefs
  onNewsPrefs: (n: NewsPrefs) => void
  measureLot: number
  onMeasureLot: (v: number) => void
  measureLots: Record<string, number>
  onMeasureLots: (m: Record<string, number>) => void
  fees: FeeModel | null
  zoneSettings: ZoneSettings
  onZoneSettings: (z: ZoneSettings) => void
  zones: Zone[]
  signalTools: SignalInstance[]
  onSignalTools: (l: SignalInstance[]) => void
  toolSignals: SignalResult[]
  projections: ProjectionInstance[]
  onProjections: (l: ProjectionInstance[]) => void
  projStats: ProjectionStats[]
  /** panneaux venus de l'ancienne colonne de droite (watchlist, tendances, stratégies) */
  panels: Record<'watchlist' | 'trends' | 'strategies', ReactNode>
  onClose?: () => void
  hideTabs?: ToolboxTab[]        // onglets masqués (ex. Trading pendant un backtest)
}

export default function Toolbox(p: Props) {
  return (
    <aside className="toolbox">
      <div className="tb-head">
        <div className="tabs tb-tabs">
          {TABS.filter((x) => !p.hideTabs?.includes(x.id)).map((x) => <button key={x.id} className={p.tab === x.id ? 'on' : ''} onClick={() => p.onTab(x.id)}>{x.label}</button>)}
        </div>
        {p.onClose && <button title="Fermer la boîte à outils" onClick={p.onClose}>✕</button>}
      </div>
      <div className={`tb-body ${p.tab === 'watchlist' || p.tab === 'trends' || p.tab === 'strategies' ? 'panel' : ''}`}>
        {(p.tab === 'watchlist' || p.tab === 'trends' || p.tab === 'strategies') && p.panels[p.tab]}
        {p.tab === 'indicators' && <IndicatorsTab {...p} />}
        {p.tab === 'signals' && <SignalsTab {...p} />}
        {p.tab === 'projection' && <ProjectionTab {...p} />}
        {p.tab === 'objects' && <ObjectsTab {...p} />}
        {p.tab === 'news' && <NewsTab symbol={p.symbol} prefs={p.newsPrefs} onPrefs={p.onNewsPrefs} />}
        {p.tab === 'trading' && !p.hideTabs?.includes('trading') && <TradingTab {...p} />}
      </div>
    </aside>
  )
}

// =============================================================================== indicateurs
// ---- éléments communs : ligne repliable + choix des unités de temps ------------------------------------
function useOpen() {
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  return [open, toggle] as const
}

/** Résumé des UT : « toutes les UT » ou « 1h · 4h » */
function tfSummary(tfs: number[] | undefined, timeframes: Timeframe[]) {
  if (!tfs || tfs.length === 0 || tfs.length >= timeframes.length) return 'toutes les UT'
  return timeframes.filter((t) => tfs.includes(t.tf)).map((t) => t.label).join(' · ')
}

/** Cases à cocher des unités de temps où l'élément est visible (aucune restriction = toutes). */
function TfPicker({ value, timeframes, current, onChange }: { value: number[] | undefined; timeframes: Timeframe[]; current: number; onChange: (v: number[] | null) => void }) {
  const all = !value || value.length === 0
  const has = (tf: number) => all || value!.includes(tf)
  const flip = (tf: number) => {
    const next = timeframes.map((t) => t.tf).filter((x) => (x === tf ? !has(x) : has(x)))
    if (next.length === 0) return                        // au moins une UT
    onChange(next.length === timeframes.length ? null : next)
  }
  return (
    <div className="tf-picker">
      <span className="muted small">Visible sur</span>
      <div className="tf-chips">
        {timeframes.map((t) => (
          <button key={t.tf} className={`${has(t.tf) ? 'on' : ''} ${t.tf === current ? 'cur' : ''}`}
                  title={t.tf === current ? 'Unité de temps affichée' : undefined} onClick={() => flip(t.tf)}>{t.label}</button>
        ))}
        <button className="link" disabled={all} onClick={() => onChange(null)}>Toutes</button>
        <button className="link" title="Seulement l'unité de temps affichée" onClick={() => onChange([current])}>Celle-ci</button>
      </div>
    </div>
  )
}

function IndicatorsTab(p: Props) {
  const [pick, setPick] = useState(INDICATORS[0].id)
  const [open, toggle] = useOpen()
  const upd = (uid: string, patch: Partial<IndicatorInstance>) => p.onIndicators(p.indicators.map((i) => (i.uid === uid ? { ...i, ...patch } : i)))
  return (
    <>
      <div className="tb-row">
        <select value={pick} onChange={(e) => setPick(e.target.value)}>
          <optgroup label="Sur le graphique">
            {INDICATORS.filter((d) => d.placement === 'overlay').map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </optgroup>
          <optgroup label="Panneau séparé">
            {INDICATORS.filter((d) => d.placement === 'pane').map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </optgroup>
        </select>
        <button className="primary" onClick={() => { const n = newIndicator(pick); p.onIndicators([...p.indicators, n]); toggle(n.uid) }}>+ Ajouter</button>
      </div>
      <p className="muted small">{indicatorDef(pick)?.description}</p>
      <ZonesCard {...p} />
      <div className="tb-title">Indicateurs de {p.symbol} ({p.indicators.length})</div>
      <p className="muted small">Chaque actif garde ses propres indicateurs (et ses outils de signaux).</p>
      {p.indicators.length === 0 && <p className="muted">Aucun indicateur sur ce graphique.</p>}
      {p.indicators.map((i) => {
        const d = indicatorDef(i.id)
        if (!d) return null
        const isOpen = open.has(i.uid)
        const here = shownOnTf(i.tfs, p.tf)
        return (
          <div key={i.uid} className={`tb-acc ${isOpen ? 'open' : ''} ${i.visible && here ? '' : 'dim'}`}>
            <div className="tb-item">
              <button className="grow left" onClick={() => toggle(i.uid)} title={isOpen ? 'Replier' : 'Voir les paramètres'}>
                <span className="chev">{isOpen ? '▾' : '▸'}</span> {indicatorLabel(i)}
                <span className="muted small"> · {tfSummary(i.tfs, p.timeframes)}{!here && ' (masqué ici)'}</span>
              </button>
              <button title={i.visible ? 'Masquer' : 'Afficher'} onClick={() => upd(i.uid, { visible: !i.visible })}>{i.visible ? '👁' : '🚫'}</button>
              <button title="Supprimer" onClick={() => p.onIndicators(p.indicators.filter((x) => x.uid !== i.uid))}>🗑</button>
            </div>
            {isOpen && (
            <div className="tb-card">
            <p className="muted small">{d.name} · {d.placement === 'overlay' ? 'sur le graphique' : 'panneau séparé'}</p>
            <div className="tb-params">
              {d.params.map((pr) => (
                <label key={pr.key} className={pr.options ? 'wide' : undefined}>
                  <span>{pr.label}</span>
                  {pr.options
                    ? <select value={i.params[pr.key] ?? pr.default} onChange={(e) => upd(i.uid, { params: { ...i.params, [pr.key]: Number(e.target.value) } })}>
                        {pr.options.map((o, k) => <option key={k} value={k}>{o}</option>)}
                      </select>
                    : <NumberField min={pr.min} max={pr.max} step={pr.step ?? 1} value={i.params[pr.key] ?? pr.default}
                                   onChange={(v) => { if (v != null) upd(i.uid, { params: { ...i.params, [pr.key]: v } }) }} />}
                </label>
              ))}
              {i.colors.map((c, k) => (
                <label key={k} className="color">
                  <span>Couleur {i.colors.length > 1 ? k + 1 : ''}</span>
                  <input type="color" value={c.slice(0, 7)} onChange={(e) => upd(i.uid, { colors: i.colors.map((x, j) => (j === k ? e.target.value : x)) })} />
                </label>
              ))}
            </div>
            <TfPicker value={i.tfs} timeframes={p.timeframes} current={p.tf} onChange={(v) => upd(i.uid, { tfs: v ?? undefined })} />
            {AI_FIXED[i.id] && (() => {
              const q = { ...aiParamsOf(i.params), ...AI_FIXED[i.id] }
              return <AiExplorer symbol={p.symbol} tf={p.tf} params={q} h={q.h} n={q.n}
                                 onApply={(h, n) => upd(i.uid, { params: { ...i.params, h, n } })} />
            })()}
            </div>
            )}
          </div>
        )
      })}
    </>
  )
}

// =============================================================================== signaux
const fmtDate = (s: number) => new Date(s * 1000).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
const sgn = (v: number, d = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })}`

function SignalsTab(p: Props) {
  const [pick, setPick] = useState(SIGNAL_TOOLS[0].id)
  const [open, toggle] = useOpen()
  const upd = (uid: string, patch: Partial<SignalInstance>) => p.onSignalTools(p.signalTools.map((s) => (s.uid === uid ? { ...s, ...patch } : s)))
  const tfLabel = p.timeframes.find((t) => t.tf === p.tf)?.label ?? `${p.tf}s`
  return (
    <>
      <div className="tb-row">
        <select value={pick} onChange={(e) => setPick(e.target.value)}>
          {SIGNAL_TOOLS.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <button className="primary" onClick={() => { const n = newSignalTool(pick); p.onSignalTools([...p.signalTools, n]); toggle(n.uid) }}>+ Ajouter</button>
      </div>
      <p className="muted small">{signalToolDef(pick)?.description}</p>
      <div className="tb-title">Outils de signaux de {p.symbol} ({p.signalTools.length})</div>
      {p.signalTools.length === 0 && <p className="muted">Aucun outil. Ajoutez-en un pour afficher ses signaux sur le graphique.</p>}
      {p.signalTools.map((s) => {
        const d = signalToolDef(s.id)
        if (!d) return null
        const isOpen = open.has(s.uid)
        const here = shownOnTf(s.tfs, p.tf)
        const r = p.toolSignals.find((x) => x.uid === s.uid && x.tf === p.tf)
        const q = { ...Object.fromEntries(d.params.map((x) => [x.key, x.default])), ...s.params }
        const exits = q.tp > 0 || q.sl > 0 || Boolean(q.figTp) || Boolean(q.figSl)
        return (
          <div key={s.uid} className={`tb-acc ${isOpen ? 'open' : ''} ${s.visible && here ? '' : 'dim'}`}>
            <div className="tb-item">
              <button className="grow left" onClick={() => toggle(s.uid)} title={isOpen ? 'Replier' : 'Voir les réglages et les signaux'}>
                <span className="chev">{isOpen ? '▾' : '▸'}</span> {signalToolLabel(s)}
                <span className="muted small"> · {tfSummary(s.tfs, p.timeframes)}{!here && ' (masqué ici)'}{r && s.visible && here ? ` · ${r.stats.signals} signaux` : ''}</span>
              </button>
              <button title={s.visible ? 'Masquer les signaux' : 'Afficher les signaux'} onClick={() => upd(s.uid, { visible: !s.visible })}>{s.visible ? '👁' : '🚫'}</button>
              <button title="Supprimer" onClick={() => p.onSignalTools(p.signalTools.filter((x) => x.uid !== s.uid))}>🗑</button>
            </div>
            {isOpen && (
              <div className="tb-card">
                <p className="muted small">{d.description}</p>
                <div className="tb-params">
                  {d.params.map((pr) => (
                    <label key={pr.key} className={pr.options ? 'wide' : undefined}>
                      <span>{pr.label}</span>
                      {pr.options
                        ? <select value={q[pr.key]} onChange={(e) => upd(s.uid, { params: { ...s.params, [pr.key]: Number(e.target.value) } })}>
                            {pr.options.map((o, k) => <option key={k} value={k}>{o}</option>)}
                          </select>
                        : <NumberField min={pr.min} max={pr.max} step={pr.step ?? 1} value={q[pr.key]}
                                       onChange={(v) => { if (v != null) upd(s.uid, { params: { ...s.params, [pr.key]: v } }) }} />}
                    </label>
                  ))}
                </div>
                <TfPicker value={s.tfs} timeframes={p.timeframes} current={p.tf} onChange={(v) => upd(s.uid, { tfs: v ?? undefined })} />
                {exits && <SuppressorsEditor value={s.suppressors} onChange={(v) => upd(s.uid, { suppressors: v })} />}
                {exits && <MoneyEditor value={s.money} onChange={(v) => upd(s.uid, { money: v })} />}
                {exits && !d.simulate && <LossOptEditor value={s.lossOpt} onChange={(v) => upd(s.uid, { lossOpt: v })} />}
                {s.id === 'rsi-bol' && (() => {
                  const rsiUid = `sig-${s.uid}-rsi`, bbUid = `sig-${s.uid}-bb`
                  const has = p.indicators.some((i) => i.uid === rsiUid || i.uid === bbUid)
                  const want: IndicatorInstance[] = [
                    { ...newIndicator('rsi'), uid: rsiUid, params: { n: q.rsi, lo: q.buy, hi: q.sell, mid: 50 }, tfs: s.tfs },
                    { ...newIndicator('bb'), uid: bbUid, params: { n: q.bb, k: q.k }, tfs: s.tfs },
                  ]
                  return (
                    <div className="tb-row">
                      <button onClick={() => p.onIndicators([...p.indicators.filter((i) => i.uid !== rsiUid && i.uid !== bbUid), ...want])}
                              title="Ajoute (ou met à jour) un RSI avec les niveaux de l'outil et ses bandes de Bollinger">
                        {has ? '↻ Mettre à jour le RSI et les bandes' : '+ Tracer le RSI (niveaux de l\'outil) et les bandes'}</button>
                      {has && <button onClick={() => p.onIndicators(p.indicators.filter((i) => i.uid !== rsiUid && i.uid !== bbUid))}>Retirer</button>}
                    </div>
                  )
                })()}
                {!s.visible || !here ? <p className="muted small">Outil masqué sur cette unité de temps : pas de signaux calculés.</p> : !r ? <p className="muted small">Calcul…</p> : (
                  <>
                    <div className="tb-title">Bilan sur l'historique affiché ({p.symbol} · {tfLabel} · {r.bars} bougies)</div>
                    {exits ? (
                      <table className="tb-table">
                        <tbody>
                          <tr><td>Signaux pris</td><td>{r.stats.signals}{q.one >= 1 ? (Math.round(q.one) === 1 ? ' (un trade à la fois)' : ` (au plus ${Math.round(q.one)} ouverts ensemble)`) : ''}</td></tr>
                          <tr><td>Trades clôturés</td><td>{r.stats.trades} · {r.stats.trades ? Math.round((100 * r.stats.wins) / r.stats.trades) : 0} % gagnants{r.stats.open ? ` · ${r.stats.open} en cours` : ''}</td></tr>
                          <tr><td>Résultat brut</td><td className={r.stats.grossPips >= 0 ? 'up' : 'down'}>{sgn(r.stats.grossPips)} pips</td></tr>
                          <tr><td>Résultat net (frais {q.cost} pips/trade)</td><td className={r.stats.netPips >= 0 ? 'up' : 'down'}>{sgn(r.stats.netPips)} pips</td></tr>
                          {r.stats.trades > 0 && <tr><td>Net par trade</td><td className={r.stats.netPips >= 0 ? 'up' : 'down'}>{sgn(r.stats.netPips / r.stats.trades, 2)} pips</td></tr>}
                          {r.stats.blocked.signals > 0 && <>
                            <tr className="supp-row"><td colSpan={2}><strong>⛔ Trades non pris (suppresseurs, money management) : {r.stats.blocked.signals}</strong></td></tr>
                            <tr className="supp-row"><td>Clôturés (simulés)</td><td>{r.stats.blocked.trades} · {r.stats.blocked.trades ? Math.round((100 * r.stats.blocked.wins) / r.stats.blocked.trades) : 0} % gagnants</td></tr>
                            <tr className="supp-row"><td>Ce qu'ils auraient donné (net)</td><td className={r.stats.blocked.netPips >= 0 ? 'up' : 'down'}>{sgn(r.stats.blocked.netPips)} pips
                              <span className="muted small"> → {r.stats.blocked.netPips > 0 ? 'manqué' : 'évité'}</span></td></tr>
                          </>}
                        </tbody>
                      </table>
                    ) : <p className="muted small">{r.stats.signals} signaux. Pas d'objectif ni de stop : aucune sortie simulée.</p>}
                    <p className="muted small">Indicatif : quelques centaines de bougies ne suffisent pas à juger une règle. {d.note}</p>
                    {r.list.length > 0 && (
                      <table className="tb-table">
                        <thead><tr><th>Bougie</th><th>Sens</th><th>Entrée</th><th>Sortie</th></tr></thead>
                        <tbody>
                          {r.list.slice(-12).reverse().map((x, k) => (
                            <tr key={`${x.time}-${x.mark ? 'r' : 's'}-${x.side}-${k}`} title={x.blocked ? `NON PRIS — ${x.blocked}\n${x.detail}` : x.detail}>
                              <td>{fmtDate(x.time)}</td>
                              <td className={x.blocked ? 'muted' : x.side === 'up' ? 'up' : 'down'}>{x.blocked ? '⛔ ' : ''}{x.mark ? (x.side === 'up' ? '🎯 sens recherché ▲' : '🎯 sens recherché ▼') : x.side === 'up' ? '▲ achat' : '▼ vente'}{x.label ? <span className="muted small"> · {x.label}</span> : null}</td>
                              <td>{fmtPx(x.price)}</td>
                              <td className={x.exit ? (x.exit.pips > 0 ? 'up' : 'down') : 'muted'}>
                                {x.exit ? `${x.exit.kind === 'tp' ? 'objectif' : x.exit.kind === 'close' ? 'fermeture' : 'stop'} ${sgn(x.exit.pips, 0)} pips` : x.open ? 'en cours' : '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

// ---- projection : un autre actif superposé au graphique ------------------------------
function ProjectionTab(p: Props) {
  const [watch, setWatch] = useState<{ symbol: string; display_name: string }[]>([])
  const [pick, setPick] = useState('')
  const [open, toggle] = useOpen()
  useEffect(() => { api.watchlist().then((w) => setWatch(w.map((x) => ({ symbol: x.symbol, display_name: x.display_name })))).catch(() => {}) }, [])
  const choices = watch.filter((w) => w.symbol !== p.symbol)
  const sel = choices.find((w) => w.symbol === pick) ?? choices[0]
  const upd = (uid: string, patch: Partial<ProjectionInstance>) => p.onProjections(p.projections.map((x) => (x.uid === uid ? { ...x, ...patch } : x)))
  const mainName = watch.find((w) => w.symbol === p.symbol)?.display_name ?? p.symbol
  const tfLabel = p.timeframes.find((t) => t.tf === p.tf)?.label ?? `${p.tf}s`
  const f2 = (v: number) => (Number.isFinite(v) ? v.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—')
  return (
    <>
      <div className="tb-row">
        <select value={sel?.symbol ?? ''} onChange={(e) => setPick(e.target.value)}>
          {choices.map((w) => <option key={w.symbol} value={w.symbol}>{w.display_name}</option>)}
        </select>
        <button className="primary" disabled={!sel} onClick={() => {
          if (!sel) return
          const n = newProjection(sel.symbol, sel.display_name, p.projections)
          p.onProjections([...p.projections, n]); toggle(n.uid)
        }}>+ Projeter</button>
      </div>
      <p className="muted small">Superpose un autre actif de la watchlist sur le graphique, à la même unité de temps, avec sa propre
        échelle : on compare la forme des mouvements. La corrélation est mesurée sur les variations bougie à bougie aux heures
        communes (pas sur les prix : deux prix qui montent paraissent toujours liés).</p>
      <div className="tb-title">Actifs projetés ({p.projections.length})</div>
      {p.projections.length === 0 && <p className="muted">Aucun. Choisissez un actif et cliquez sur « Projeter ».</p>}
      {p.projections.map((x) => {
        const isOpen = open.has(x.uid)
        const same = x.symbol === p.symbol
        const st = p.projStats.find((s) => s.uid === x.uid && s.tf === p.tf)
        const lag0 = st?.lags.find((l) => l.k === 0)
        return (
          <div key={x.uid} className={`tb-acc ${isOpen ? 'open' : ''} ${x.visible && !same ? '' : 'dim'}`}>
            <div className="tb-item">
              <button className="grow left" onClick={() => toggle(x.uid)} title={isOpen ? 'Replier' : 'Voir les réglages et la corrélation'}>
                <span className="chev">{isOpen ? '▾' : '▸'}</span> <span style={{ color: x.color }}>━</span> {x.label}{x.invert ? ' (inversé)' : ''}
                <span className="muted small">{same ? ' · actif affiché' : st && x.visible ? ` · r = ${f2(st.r)}` : ''}</span>
              </button>
              <button title={x.visible ? 'Masquer' : 'Afficher'} onClick={() => upd(x.uid, { visible: !x.visible })}>{x.visible ? '👁' : '🚫'}</button>
              <button title="Supprimer" onClick={() => p.onProjections(p.projections.filter((y) => y.uid !== x.uid))}>🗑</button>
            </div>
            {isOpen && (
              <div className="tb-card">
                <div className="tb-params">
                  <label><span>Affichage</span>
                    <select value={x.mode} onChange={(e) => upd(x.uid, { mode: e.target.value as ProjectionInstance['mode'] })}>
                      <option value="line">Courbe (clôtures)</option><option value="candles">Bougies</option>
                    </select></label>
                  <label><span>Échelle</span>
                    <select value={x.scale} onChange={(e) => upd(x.uid, { scale: e.target.value as ProjectionInstance['scale'] })}>
                      <option value="overlay">Superposée (ajustée à l'écran)</option><option value="left">Axe de gauche</option>
                    </select></label>
                  <label><span>Couleur</span><input type="color" value={x.color} onChange={(e) => upd(x.uid, { color: e.target.value })} /></label>
                  <label className="check"><input type="checkbox" checked={x.invert} onChange={(e) => upd(x.uid, { invert: e.target.checked })} />
                    <span>Inverser (1 / prix)</span></label>
                </div>
                {same ? <p className="muted small">C'est l'actif affiché : changez d'actif sur le graphique pour le comparer.</p>
                  : !x.visible ? <p className="muted small">Projection masquée.</p>
                  : !st ? <p className="muted small">Chargement…</p> : (
                  <>
                    <div className="tb-title">Corrélation avec {mainName} ({tfLabel})</div>
                    <table className="tb-table">
                      <tbody>
                        <tr><td>Tout l'historique commun ({st.n} variations)</td>
                          <td className={st.lo > 0 ? 'up' : st.hi < 0 ? 'down' : ''}>r = {f2(st.r)} <span className="muted small">[{f2(st.lo)} ; {f2(st.hi)}]</span></td></tr>
                        {st.recent && <tr><td>{st.recent.n} dernières bougies</td>
                          <td className={st.recent.lo > 0 ? 'up' : st.recent.hi < 0 ? 'down' : ''}>r = {f2(st.recent.r)} <span className="muted small">[{f2(st.recent.lo)} ; {f2(st.recent.hi)}]</span></td></tr>}
                      </tbody>
                    </table>
                    <p className="small"><strong>{corrText(st.r, st.lo, st.hi)}</strong>{st.recent ? `, ces derniers temps : ${corrText(st.recent.r, st.recent.lo, st.recent.hi)}` : ''}.</p>
                    {lag0 && st.n >= 30 && <p className="muted small">{leadText(st, x.label, mainName)}</p>}
                    <details className="small">
                      <summary className="muted">Décalages (−5 à +5 bougies)</summary>
                      <table className="tb-table">
                        <thead><tr><th>Décalage</th><th>r</th></tr></thead>
                        <tbody>
                          {st.lags.map((l) => (
                            <tr key={l.k}><td>{l.k === 0 ? 'même bougie' : l.k > 0 ? `${x.label} ${l.k} avant` : `${mainName} ${-l.k} avant`}</td><td>{f2(l.r)}</td></tr>
                          ))}
                        </tbody>
                      </table>
                    </details>
                    <p className="muted small">Entre crochets : marge d'erreur à 95 %. r va de −1 (toujours en sens opposé) à +1 (toujours dans le même
                      sens). Une corrélation au même instant ne permet pas de prévoir : elle dit que les deux bougent ensemble, pas lequel entraîne l'autre.</p>
                  </>
                )}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

// zones de support / résistance détectées automatiquement
function ZonesCard(p: Props) {
  const z = p.zoneSettings
  const set = (patch: Partial<ZoneSettings>) => p.onZoneSettings({ ...z, ...patch })
  const pip = pipSize(p.symbol)
  return (
    <div className="tb-card zones">
      <div className="tb-card-head">
        <strong>Zones de support / résistance</strong><span className="grow" />
        <button className={z.enabled ? 'on' : ''} onClick={() => set({ enabled: !z.enabled })}>{z.enabled ? 'Activées' : 'Désactivées'}</button>
      </div>
      <p className="muted small">Sommets et creux (pivots) regroupés en zones ; plus une zone est touchée (et récemment), plus elle est marquée.</p>
      {z.enabled && (
        <>
          <div className="tb-params">
            <label title="Bougies de chaque côté pour valider un sommet ou un creux (plus grand = zones plus importantes)"><span>Sensibilité (bougies)</span>
              <NumberField min={2} max={50} step={1} value={z.pivot} onChange={(v) => { if (v != null) set({ pivot: Math.round(v) }) }} /></label>
            <label title="Distance maximale entre deux touches d'une même zone, en multiples de l'ATR"><span>Largeur (× ATR)</span>
              <NumberField min={0.1} max={5} step={0.1} value={z.tolAtr} onChange={(v) => { if (v != null) set({ tolAtr: v }) }} /></label>
            <label><span>Touches minimum</span>
              <NumberField min={1} max={20} step={1} value={z.minTouches} onChange={(v) => { if (v != null) set({ minTouches: Math.round(v) }) }} /></label>
            <label><span>Nombre de zones</span>
              <NumberField min={1} max={30} step={1} value={z.maxZones} onChange={(v) => { if (v != null) set({ maxZones: Math.round(v) }) }} /></label>
            <label><span>Bougies analysées</span>
              <NumberField min={100} max={5000} step={100} value={z.lookback} onChange={(v) => { if (v != null) set({ lookback: Math.round(v) }) }} /></label>
          </div>
          {p.zones.length === 0 && <p className="muted small">Aucune zone avec ces réglages (essayez une sensibilité plus faible ou plus de bougies).</p>}
          {p.zones.length > 0 && (
            <table className="tb-table">
              <thead><tr><th>Zone</th><th>Prix</th><th>Touches</th><th>Distance</th><th /></tr></thead>
              <tbody>
                {p.zones.map((x, k) => (
                  <tr key={k}>
                    <td className={x.kind === 'support' ? 'up' : x.kind === 'resistance' ? 'down' : 'warn'}>
                      {x.kind === 'support' ? 'Support' : x.kind === 'resistance' ? 'Résistance' : 'En test'}</td>
                    <td>{fmtPx(x.low)} – {fmtPx(x.high)}</td>
                    <td title={`${x.supports} creux, ${x.resists} sommets`}>{x.touches}</td>
                    <td>{p.price == null ? '—' : `${(((x.kind === 'support' ? x.high : x.kind === 'resistance' ? x.low : p.price) - p.price) / pip).toFixed(0)} pips`}</td>
                    <td><button title="Figer cette zone en rectangle modifiable (onglet Objets)" onClick={() => p.chart.current?.freezeZone(x)}>📌</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  )
}

// =============================================================================== objets
function ObjectsTab(p: Props) {
  const groups = [...new Set(OBJECT_TOOLS.map((t) => t.group))]
  const [open, toggle] = useOpen()
  return (
    <>
      {groups.map((g) => (
        <div key={g}>
          <div className="tb-title">{g}</div>
          <div className="tb-tools">
            {OBJECT_TOOLS.filter((t) => t.group === g).map((t) => (
              <button key={t.kind} title={t.label} className={p.tool === t.kind ? 'on' : ''} onClick={() => p.onTool(p.tool === t.kind ? null : t.kind)}>
                <span className="ico">{t.icon}</span><span className="small">{t.label}</span>
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="tb-params">
        <label><span>Lot des nouvelles mesures de gain</span>
          <NumberField min={0.01} max={1000} step={0.01} value={p.measureLot} onChange={(v) => { if (v != null && v > 0) p.onMeasureLot(v) }} /></label>
      </div>
      <div className="tb-row">
        <button className={p.magnet ? 'on' : ''} onClick={() => p.onMagnet(!p.magnet)}>🧲 Aimant {p.magnet ? 'activé' : 'désactivé'}</button>
        <span className="grow" />
        <button onClick={p.onClearDrawings} disabled={!p.drawings.length}>🗑 Tout effacer</button>
      </div>
      <div className="tb-title">Objets sur {p.symbol} ({p.drawings.length})</div>
      {p.drawings.length === 0 && <p className="muted">Aucun objet. Choisissez un outil puis cliquez sur le graphique.</p>}
      {p.drawings.map((d) => {
        const hidden = Boolean((d as { hidden?: boolean }).hidden)
        const isMeasure = MEASURE_KINDS.has(d.kind)
        const tfs = drawingTfs(d)
        const here = shownOnTf(tfs, p.tf)
        const isOpen = open.has(d.id)
        return (
          <div key={d.id} className={`tb-acc ${isOpen ? 'open' : ''} ${hidden || !here ? 'dim' : ''}`}>
            <div className="tb-item">
              <button className="grow left" title={isOpen ? 'Replier' : 'Voir les paramètres'} onClick={() => toggle(d.id)}>
                <span className="chev">{isOpen ? '▾' : '▸'}</span> {isMeasure ? 'Mesure de gain ($)' : kindLabel(d.kind)}
                <span className="muted small"> · {tfSummary(tfs, p.timeframes)}{!here && ' (masqué ici)'}</span>
              </button>
              <button title={hidden ? 'Afficher' : 'Masquer'} onClick={() => p.chart.current?.setDrawingHidden(d.id, !hidden)}>{hidden ? '🚫' : '👁'}</button>
              <button title="Supprimer" onClick={() => p.chart.current?.removeDrawing(d.id)}>🗑</button>
            </div>
            {isOpen && (
              <div className="tb-card">
                <div className="tb-row">
                  <button disabled={hidden || !here} title={hidden || !here ? 'Objet masqué sur cette unité de temps' : undefined}
                          onClick={() => p.chart.current?.selectDrawing(d.id)}>Sélectionner sur le graphique</button>
                </div>
                <TfPicker value={tfs} timeframes={p.timeframes} current={p.tf} onChange={(v) => p.chart.current?.setDrawingTfs(d.id, v)} />
                {isMeasure && <MeasureCard {...p} drawing={d} />}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

// calculateur d'une mesure : « combien aurais-je gagné avec N lots ? »
function MeasureCard(p: Props & { drawing: Drawing }) {
  const pts = (p.drawing as { points?: { price: number }[] }).points ?? []
  if (pts.length < 2) return null
  const [p0, p1] = [pts[0].price, pts[1].price]
  const lots = p.measureLots[p.drawing.id] ?? p.measureLot
  const fees = p.fees ?? DERIV_FEES
  const c = tradeCalc(p.symbol, p0, p1, lots, fees)
  const up = p1 >= p0
  return (
    <div className="tb-card measure">
      <div className="tb-params">
        <label><span>Lot</span>
          <NumberField min={0.01} max={1000} step={0.01} value={lots}
                       onChange={(v) => { if (v != null && v > 0) p.onMeasureLots({ ...p.measureLots, [p.drawing.id]: v }) }} /></label>
        <span className="muted small">{fmtPx(p0)} → {fmtPx(p1)} · {c.pips >= 0 ? '+' : ''}{c.pips.toFixed(1)} pips</span>
      </div>
      <table className="tb-table">
        <tbody>
          <tr><td>Si {up ? 'achat' : 'vente'} (sens du mouvement)</td><td className="up">{usd(Math.abs(c.gross))}</td><td>net {usd(up ? c.netBuy : c.netSell)}</td></tr>
          <tr><td>Si {up ? 'vente' : 'achat'} (contre le mouvement)</td><td className="down">{usd(-Math.abs(c.gross))}</td><td>net {usd(up ? c.netSell : c.netBuy)}</td></tr>
          <tr><td>Commission (aller-retour)</td><td colSpan={2}>{usd(-c.commission)}</td></tr>
          <tr><td>Marge nécessaire (levier {fees.leverage})</td><td colSpan={2}>{usd(c.margin).replace('+', '')}</td></tr>
          <tr><td>Valeur d'un pip</td><td colSpan={2}>{usd(c.pipValue).replace('+', '')}{c.approx ? ' (≈ paire croisée)' : ''}</td></tr>
        </tbody>
      </table>
      <p className="muted small">Frais : {p.fees ? 'réglages du compte simulé sélectionné' : 'modèle Deriv (0,024 % du nominal), aucun compte sélectionné'}.</p>
    </div>
  )
}

// =============================================================================== trading simulé
const DEFAULTS: SimSettings & { balance: number } = {
  name: 'Compte simulé', balance: 500, leverage: 100, commission_mode: 'pct', commission_value: 0.024, spread_pips: 0, stop_out_level: 50,
}

function TradingTab(p: Props) {
  const [accounts, setAccounts] = useState<SimAccount[]>([])
  const [acc, setAcc] = useState<SimAccount | null>(null)
  const [hist, setHist] = useState<{ positions: SimPosition[]; ledger: SimLedger[] } | null>(null)
  const [view, setView] = useState<'ticket' | 'history' | 'settings' | 'new'>('ticket')
  const [volume, setVolume] = useState(0.01)
  const [sl, setSl] = useState<number | null>(null)
  const [tp, setTp] = useState<number | null>(null)
  const [otype, setOtype] = useState<'market' | OrderType>('market')
  const [oprice, setOprice] = useState<number | null>(null)
  const [expiry, setExpiry] = useState<number | null>(null)
  const [pending, setPending] = useState<SimOrder[]>([])
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const flash = (ok: boolean, text: string) => { setMsg({ ok, text }); window.setTimeout(() => setMsg(null), 5000) }

  // comptes
  useEffect(() => {
    api.simAccounts().then((l) => {
      setAccounts(l)
      if (!l.length) setView('new')
      else if (p.accountId == null || !l.some((a) => a.id === p.accountId)) p.onAccountId(l[0].id)
    }).catch((e) => flash(false, errText(e)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // résumé du compte (rafraîchi en continu) + positions de l'actif pour le graphique
  useEffect(() => {
    if (p.accountId == null) return
    let stop = false
    const load = () => {
      api.simAccount(p.accountId!).then((a) => { if (!stop) setAcc(a) }).catch(() => {})
      api.simPositions(p.symbol, p.accountId!).then((l) => { if (!stop) p.onSimPositions(l) }).catch(() => {})
      api.simPending(p.accountId!).then((l) => { if (!stop) { setPending(l); p.onSimOrders(l) } }).catch(() => {})
    }
    load()
    const id = window.setInterval(load, 2000)
    return () => { stop = true; window.clearInterval(id) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.accountId, p.symbol, p.simSignal])

  const [pastOrders, setPastOrders] = useState<SimOrder[]>([])
  useEffect(() => {
    if (view !== 'history' || p.accountId == null) return
    api.simHistory(p.accountId).then(setHist).catch((e) => flash(false, errText(e)))
    api.simPending(p.accountId, undefined, true).then((l) => setPastOrders(l.filter((o) => o.status !== 'pending'))).catch(() => {})
  }, [view, p.accountId, p.simSignal])

  const px = p.price
  const est = useMemo(() => {
    if (!acc || px == null || !(volume > 0)) return null
    const notional = volume * lotSize(p.symbol) * px * usdFactor(p.symbol, px)
    const comm = acc.commission_mode === 'pct' ? (notional * acc.commission_value) / 100 : acc.commission_mode === 'per_lot' ? volume * acc.commission_value : 0
    const pipUsd = volume * lotSize(p.symbol) * pipSize(p.symbol) * usdFactor(p.symbol, px)
    return { notional, margin: notional / acc.leverage, comm, pipUsd }
  }, [acc, px, volume, p.symbol])
  const spread = acc ? acc.spread_pips * pipSize(p.symbol) : 0
  const ask = px == null ? null : px + spread / 2
  const bid = px == null ? null : px - spread / 2

  const refreshOrders = async () => {
    if (p.accountId == null) return
    const l = await api.simPending(p.accountId)
    setPending(l); p.onSimOrders(l)
  }
  const order = async (side: 'buy' | 'sell') => {
    if (p.accountId == null) return
    setBusy(true)
    try {
      if (otype !== 'market') {
        if (oprice == null) throw new Error('Indiquez le prix de déclenchement de l’ordre.')
        const o = await api.simPlace({ account_id: p.accountId, symbol: p.symbol, side, type: otype, price: oprice, volume,
          sl, tp, expires_minutes: expiry })
        flash(true, `Ordre ${o.label} ${o.volume} lot ${o.symbol} à ${fmtPx(o.price)} enregistré${o.expires_at ? ` (expire le ${new Date(o.expires_at * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })})` : ''}`)
        setSl(null); setTp(null)
        await refreshOrders()
        return
      }
      const pos = await api.simOrder({ account_id: p.accountId, symbol: p.symbol, side, volume, sl, tp })
      flash(true, `${side === 'buy' ? 'Achat' : 'Vente'} ${pos.volume} lot ${pos.symbol} à ${fmtPx(pos.entry_price)} (commission ${money(pos.commission)})`)
      setSl(null); setTp(null)
      setAcc(await api.simAccount(p.accountId))
      p.onSimPositions(await api.simPositions(p.symbol, p.accountId))
    } catch (e) { flash(false, errText(e)) } finally { setBusy(false) }
  }
  const closePos = async (id: number) => {
    try {
      const r = await api.simClose(id)
      flash((r.pnl ?? 0) >= 0, `Position clôturée : ${money(r.pnl)}`)
      if (p.accountId != null) { setAcc(await api.simAccount(p.accountId)); p.onSimPositions(await api.simPositions(p.symbol, p.accountId)) }
    } catch (e) { flash(false, errText(e)) }
  }

  const sel = (
    <div className="tb-row">
      <select value={p.accountId ?? ''} onChange={(e) => p.onAccountId(Number(e.target.value))}>
        {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} · levier {a.leverage}</option>)}
      </select>
      <button onClick={() => setView('new')} title="Créer un compte simulé">+ Compte</button>
    </div>
  )

  if (view === 'new') {
    return <AccountForm title="Nouveau compte simulé" initial={DEFAULTS} withBalance onCancel={accounts.length ? () => setView('ticket') : undefined}
      onSubmit={async (v) => {
        try {
          const a = await api.simCreate(v as SimSettings & { balance: number })
          setAccounts([...accounts, a]); p.onAccountId(a.id); setView('ticket'); flash(true, `Compte « ${a.name} » créé avec ${money(a.balance)}`)
        } catch (e) { flash(false, errText(e)) }
      }} msg={msg} />
  }
  if (!acc) return <>{sel}<p className="muted">Chargement du compte…</p></>

  const mine = acc.positions
  return (
    <>
      {sel}
      <div className="tb-account">
        <div><span className="muted small">Solde</span><strong>{money(acc.balance)}</strong></div>
        <div><span className="muted small">Fonds propres</span><strong className={acc.floating_pnl >= 0 ? 'up' : 'down'}>{money(acc.equity)}</strong></div>
        <div><span className="muted small">Latent</span><strong className={acc.floating_pnl >= 0 ? 'up' : 'down'}>{money(acc.floating_pnl)}</strong></div>
        <div><span className="muted small">Marge utilisée</span><strong>{money(acc.margin_used)}</strong></div>
        <div><span className="muted small">Marge libre</span><strong>{money(acc.free_margin)}</strong></div>
        <div><span className="muted small">Niveau de marge</span>
          <strong className={acc.margin_level != null && acc.margin_level < acc.stop_out_level * 2 ? 'down' : ''}>
            {acc.margin_level == null ? '—' : `${acc.margin_level.toFixed(0)} %`}</strong></div>
      </div>
      <p className="muted small">
        Levier {acc.leverage} · commission {acc.commission_mode === 'pct' ? `${acc.commission_value} % du nominal` : acc.commission_mode === 'per_lot' ? `${acc.commission_value} $/lot/côté` : 'aucune'}
        {' '}· spread {acc.spread_pips} pip · liquidation sous {acc.stop_out_level} % · bilan {acc.stats.return_pct >= 0 ? '+' : ''}{acc.stats.return_pct.toFixed(1)} %
      </p>
      <div className="tabs sub">
        <button className={view === 'ticket' ? 'on' : ''} onClick={() => setView('ticket')}>Ordre & positions</button>
        <button className={view === 'history' ? 'on' : ''} onClick={() => setView('history')}>Historique</button>
        <button className={view === 'settings' ? 'on' : ''} onClick={() => setView('settings')}>Réglages</button>
      </div>
      {msg && <p className={msg.ok ? 'up small' : 'down small'}>{msg.text}</p>}

      {view === 'ticket' && (
        <>
          <div className="tb-card">
            <div className="tb-card-head"><strong>{p.symbol}</strong><span className="grow" /><span className="muted small">prix {fmtPx(px)}</span></div>
            <div className="tabs sub otype">
              {(['market', 'limit', 'stop'] as const).map((t) => (
                <button key={t} className={otype === t ? 'on' : ''} onClick={() => {
                  setOtype(t)
                  if (t !== 'market' && oprice == null && px != null) setOprice(Number(px.toFixed(px >= 100 ? 3 : 5)))
                }}>{t === 'market' ? 'Au marché' : t === 'limit' ? 'Limite' : 'Stop'}</button>
              ))}
            </div>
            <p className="muted small">
              {otype === 'market' ? 'Exécuté tout de suite au prix actuel.'
                : otype === 'limit' ? 'Achat limite : sous le prix actuel (acheter moins cher). Vente limite : au-dessus (vendre plus cher).'
                : 'Achat stop : au-dessus du prix actuel (cassure à la hausse). Vente stop : en dessous (cassure à la baisse).'}
            </p>
            <div className="tb-params">
              {otype !== 'market' && <label><span>Prix de l’ordre</span><NumberField min={0} value={oprice} allowEmpty onChange={setOprice} /></label>}
              <label><span>Volume (lots)</span><NumberField min={0.01} max={1000} step={0.01} value={volume} onChange={(v) => { if (v != null) setVolume(v) }} /></label>
              <label><span>Stop-loss (prix)</span><NumberField min={0} value={sl} allowEmpty placeholder="facultatif" onChange={setSl} /></label>
              <label><span>Take-profit (prix)</span><NumberField min={0} value={tp} allowEmpty placeholder="facultatif" onChange={setTp} /></label>
              {otype !== 'market' && <label><span>Expiration</span>
                <select value={expiry ?? ''} onChange={(e) => setExpiry(e.target.value ? Number(e.target.value) : null)}>
                  <option value="">jamais (jusqu’à annulation)</option>
                  <option value={60}>1 heure</option>
                  <option value={240}>4 heures</option>
                  <option value={1440}>1 jour</option>
                  <option value={10080}>1 semaine</option>
                </select></label>}
            </div>
            {est && (
              <p className="muted small">
                Nominal ≈ {money(est.notional)} · marge ≈ {money(est.margin)} · commission ≈ {money(est.comm)} · 1 pip ≈ {money(est.pipUsd)}
                {lotSize(p.symbol) > 1 ? ` · 1 lot = ${lotSize(p.symbol).toLocaleString('fr-FR')} unités` : ' · 1 lot = 1 unité'}
              </p>
            )}
            <div className="tb-row">
              <button className="sell" disabled={busy || bid == null} onClick={() => order('sell')}>
                {otype === 'market' ? 'Vendre' : otype === 'limit' ? 'Vente limite' : 'Vente stop'}<br /><small>{fmtPx(otype === 'market' ? bid : oprice)}</small></button>
              <button className="buy" disabled={busy || ask == null} onClick={() => order('buy')}>
                {otype === 'market' ? 'Acheter' : otype === 'limit' ? 'Achat limite' : 'Achat stop'}<br /><small>{fmtPx(otype === 'market' ? ask : oprice)}</small></button>
            </div>
          </div>
          <div className="tb-title">Ordres en attente ({pending.length})</div>
          {pending.length === 0 && <p className="muted">Aucun ordre différé.</p>}
          {pending.map((o) => <PendingRow key={o.id} o={o}
            onCancel={async () => { try { await api.simCancelPending(o.id); flash(true, `Ordre ${o.label} annulé`); await refreshOrders() } catch (e) { flash(false, errText(e)) } }}
            onSave={async (pr, s2, t2) => { try { await api.simModifyPending(o.id, pr, s2, t2); flash(true, 'Ordre modifié'); await refreshOrders() } catch (e) { flash(false, errText(e)) } }} />)}
          <div className="tb-title">Positions ouvertes ({mine.length})</div>
          {mine.length === 0 && <p className="muted">Aucune position ouverte.</p>}
          {mine.map((pos) => <PositionRow key={pos.id} pos={pos} onClose={() => closePos(pos.id)}
            onSave={async (s, t) => { try { await api.simModify(pos.id, s, t); flash(true, 'Niveaux modifiés') } catch (e) { flash(false, errText(e)) } }} />)}
        </>
      )}

      {view === 'history' && (
        <>
          <div className="tb-title">Trades clôturés ({acc.stats.closed_trades}) · réussite {acc.stats.win_rate == null ? '—' : `${(acc.stats.win_rate * 100).toFixed(0)} %`} · résultat {money(acc.stats.realized_pnl)}</div>
          <table className="tb-table">
            <thead><tr><th>Date</th><th>Actif</th><th>Sens</th><th>Lots</th><th>Entrée → sortie</th><th>Motif</th><th>Résultat</th></tr></thead>
            <tbody>
              {(hist?.positions ?? []).map((x) => (
                <tr key={x.id}>
                  <td>{x.exit_time ? new Date(x.exit_time * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : ''}</td>
                  <td>{x.symbol}</td><td>{x.side === 'buy' ? 'achat' : 'vente'}</td><td>{x.volume}</td>
                  <td>{fmtPx(x.entry_price)} → {fmtPx(x.exit_price)}</td><td>{x.close_reason_label}</td>
                  <td className={(x.pnl ?? 0) >= 0 ? 'up' : 'down'}>{money(x.pnl)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="tb-title">Ordres différés passés</div>
          <table className="tb-table">
            <thead><tr><th>Date</th><th>Ordre</th><th>Lots</th><th>Prix</th><th>Statut</th></tr></thead>
            <tbody>
              {pastOrders.map((o) => (
                <tr key={o.id}>
                  <td>{o.closed_at ? new Date(o.closed_at * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : ''}</td>
                  <td>{o.label} {o.symbol}</td><td>{o.volume}</td>
                  <td>{fmtPx(o.price)}{o.fill_price != null ? ` → ${fmtPx(o.fill_price)}` : ''}</td>
                  <td className={o.status === 'filled' ? 'up' : o.status === 'rejected' ? 'down' : 'muted'} title={o.reason ?? ''}>
                    {{ filled: 'exécuté', cancelled: 'annulé', expired: 'expiré', rejected: 'rejeté', pending: 'en attente', filling: 'en cours' }[o.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="tb-title">Mouvements du compte</div>
          <table className="tb-table">
            <tbody>
              {(hist?.ledger ?? []).map((l) => (
                <tr key={l.id}><td>{new Date(l.ts * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}</td>
                  <td>{l.note}</td><td className={l.amount >= 0 ? 'up' : 'down'}>{money(l.amount)}</td><td>{money(l.balance)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {view === 'settings' && (
        <>
          <AccountForm title="Réglages du compte" initial={acc} onSubmit={async (v) => {
            try { setAcc(await api.simPatch(acc.id, v)); flash(true, 'Réglages enregistrés') } catch (e) { flash(false, errText(e)) }
          }} msg={null} />
          <FundsForm acc={acc} onDone={(a, text) => { setAcc(a); flash(true, text) }} onError={(e) => flash(false, errText(e))} />
        </>
      )}
    </>
  )
}

function PositionRow({ pos, onClose, onSave }: { pos: SimPosition; onClose: () => void; onSave: (sl: number | null, tp: number | null) => void }) {
  const [sl, setSl] = useState<number | null>(pos.sl)
  const [tp, setTp] = useState<number | null>(pos.tp)
  const dirty = sl !== pos.sl || tp !== pos.tp
  return (
    <div className="tb-card">
      <div className="tb-card-head">
        <strong className={pos.side === 'buy' ? 'buy-txt' : 'sell-txt'}>{pos.side === 'buy' ? 'Achat' : 'Vente'} {pos.volume}</strong>
        <span>{pos.symbol}</span><span className="grow" />
        <strong className={(pos.pnl ?? 0) >= 0 ? 'up' : 'down'}>{money(pos.pnl)}</strong>
        <button title="Clôturer au prix du marché" onClick={onClose}>✕</button>
      </div>
      <p className="muted small">Entrée {fmtPx(pos.entry_price)} · actuel {fmtPx(pos.current_price)} · marge {money(pos.margin)} · commission {money(pos.commission)}</p>
      <div className="tb-params">
        <label><span>SL</span><NumberField min={0} value={sl} allowEmpty placeholder="aucun" onChange={setSl} /></label>
        <label><span>TP</span><NumberField min={0} value={tp} allowEmpty placeholder="aucun" onChange={setTp} /></label>
        {dirty && <button className="primary" onClick={() => onSave(sl, tp)}>Enregistrer</button>}
      </div>
    </div>
  )
}

function PendingRow({ o, onCancel, onSave }: { o: SimOrder; onCancel: () => void; onSave: (price: number, sl: number | null, tp: number | null) => void }) {
  const [price, setPrice] = useState<number | null>(o.price)
  const [sl, setSl] = useState<number | null>(o.sl)
  const [tp, setTp] = useState<number | null>(o.tp)
  const dirty = price !== o.price || sl !== o.sl || tp !== o.tp
  return (
    <div className="tb-card pending">
      <div className="tb-card-head">
        <strong className={o.side === 'buy' ? 'buy-txt' : 'sell-txt'}>{o.label} {o.volume}</strong>
        <span>{o.symbol}</span><span className="grow" />
        <span className="muted small">{o.expires_at ? `expire ${new Date(o.expires_at * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}` : 'sans expiration'}</span>
        <button title="Annuler l’ordre" onClick={onCancel}>✕</button>
      </div>
      <div className="tb-params">
        <label><span>Prix</span><NumberField min={0} value={price} allowEmpty onChange={setPrice} /></label>
        <label><span>SL</span><NumberField min={0} value={sl} allowEmpty placeholder="aucun" onChange={setSl} /></label>
        <label><span>TP</span><NumberField min={0} value={tp} allowEmpty placeholder="aucun" onChange={setTp} /></label>
        {dirty && price != null && <button className="primary" onClick={() => onSave(price, sl, tp)}>Enregistrer</button>}
      </div>
    </div>
  )
}

function AccountForm({ title, initial, withBalance, onSubmit, onCancel, msg }: {
  title: string; initial: SimSettings & { balance?: number }; withBalance?: boolean
  onSubmit: (v: SimSettings & { balance?: number }) => void; onCancel?: () => void; msg: { ok: boolean; text: string } | null
}) {
  const [v, setV] = useState({ ...initial })
  const set = (k: string, x: string | number) => setV((o) => ({ ...o, [k]: x }))
  const presets: Record<string, Partial<SimSettings>> = {
    'Deriv Multipliers (0,024 % du nominal)': { commission_mode: 'pct', commission_value: 0.024, spread_pips: 0, leverage: 100 },
    'Courtier ECN (3,5 $/lot/côté + 0,2 pip)': { commission_mode: 'per_lot', commission_value: 3.5, spread_pips: 0.2, leverage: 30 },
    'Sans frais': { commission_mode: 'none', commission_value: 0, spread_pips: 0 },
  }
  return (
    <div className="tb-card">
      <div className="tb-card-head"><strong>{title}</strong></div>
      <div className="tb-row">
        <select defaultValue="" onChange={(e) => { const pr = presets[e.target.value]; if (pr) setV((o) => ({ ...o, ...pr })) }}>
          <option value="" disabled>Modèle de frais…</option>
          {Object.keys(presets).map((k) => <option key={k}>{k}</option>)}
        </select>
      </div>
      <div className="tb-params">
        <label><span>Nom</span><input value={v.name} onChange={(e) => set('name', e.target.value)} /></label>
        {withBalance && <label><span>Solde de départ ($)</span><NumberField min={1} value={v.balance ?? 500} onChange={(x) => { if (x != null) set('balance', x) }} /></label>}
        <label><span>Levier (1:x)</span><NumberField min={1} max={3000} step={1} value={v.leverage} onChange={(x) => { if (x != null) set('leverage', x) }} /></label>
        <label><span>Commission</span>
          <select value={v.commission_mode} onChange={(e) => set('commission_mode', e.target.value as CommissionMode)}>
            <option value="pct">% du nominal (à l'ouverture)</option>
            <option value="per_lot">$ par lot et par côté</option>
            <option value="none">aucune</option>
          </select></label>
        {v.commission_mode !== 'none' && <label><span>{v.commission_mode === 'pct' ? 'Taux (%)' : 'Montant ($/lot)'}</span>
          <NumberField min={0} value={v.commission_value} onChange={(x) => { if (x != null) set('commission_value', x) }} /></label>}
        <label><span>Spread simulé (pips)</span><NumberField min={0} value={v.spread_pips} onChange={(x) => { if (x != null) set('spread_pips', x) }} /></label>
        <label><span>Liquidation sous (% de marge)</span><NumberField min={0} value={v.stop_out_level} onChange={(x) => { if (x != null) set('stop_out_level', x) }} /></label>
      </div>
      <div className="tb-row">
        {onCancel && <button onClick={onCancel}>Annuler</button>}
        <span className="grow" />
        <button className="primary" onClick={() => onSubmit(v)}>Enregistrer</button>
      </div>
      {msg && <p className={msg.ok ? 'up small' : 'down small'}>{msg.text}</p>}
    </div>
  )
}

function FundsForm({ acc, onDone, onError }: { acc: SimAccount; onDone: (a: SimAccount, text: string) => void; onError: (e: unknown) => void }) {
  const [amount, setAmount] = useState(100)
  const [reset, setReset] = useState(acc.initial_balance)
  return (
    <div className="tb-card">
      <div className="tb-card-head"><strong>Fonds</strong></div>
      <div className="tb-params">
        <label><span>Montant ($)</span><NumberField min={0} value={amount} onChange={(x) => { if (x != null) setAmount(x) }} /></label>
        <button onClick={() => api.simDeposit(acc.id, Math.abs(amount)).then((a) => onDone(a, `Dépôt de ${money(Math.abs(amount))}`)).catch(onError)}>Déposer</button>
        <button onClick={() => api.simDeposit(acc.id, -Math.abs(amount)).then((a) => onDone(a, `Retrait de ${money(Math.abs(amount))}`)).catch(onError)}>Retirer</button>
      </div>
      <div className="tb-params">
        <label><span>Repartir avec ($)</span><NumberField min={1} value={reset} onChange={(x) => { if (x != null) setReset(x) }} /></label>
        <button className="danger" onClick={() => {
          if (window.confirm(`Clôturer toutes les positions et repartir avec ${money(reset)} ?`)) {
            api.simReset(acc.id, reset).then((a) => onDone(a, 'Compte réinitialisé')).catch(onError)
          }
        }}>Réinitialiser</button>
      </div>
    </div>
  )
}
