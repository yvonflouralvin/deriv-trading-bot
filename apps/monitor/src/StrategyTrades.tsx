// Historique d'une stratégie : bilan, liste des trades (paper / démo), signaux (tradés ou ignorés et pourquoi).

import { useEffect, useMemo, useState } from 'react'
import { api, type BacktestTrade, type StrategyRow, type StrategySignal, type Trade } from './api'
import { Equity, Modal, Stat } from './Strategies'

const money = (n: number | null | undefined) => (n == null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(2)}`)
const pct = (n: number | null | undefined) => (n == null ? '—' : `${(n * 100).toFixed(1)} %`)
const dt = (s: number | null) => (s == null ? '—' : new Date(s * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'medium' }))
const px = (v: number | null) => (v == null ? '—' : v.toFixed(v >= 100 ? 3 : 5))
const STATUS: Record<Trade['status'], string> = { open: 'en cours', won: 'gagné', lost: 'perdu', error: 'erreur' }
const PERIODS = { today: "Aujourd'hui", '7': '7 jours', '30': '30 jours', all: 'Tout' } as const
type Period = keyof typeof PERIODS
const PAGE = 2000

function sinceOf(p: Period): number | undefined {
  if (p === 'all') return undefined
  if (p === 'today') { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000) }
  return Math.floor(Date.now() / 1000) - Number(p) * 86400
}

interface Props {
  strategy: StrategyRow
  tfLabel: string
  onClose: () => void
  onShow: (label: string, trades: BacktestTrade[]) => void
  onError: (e: unknown) => void
}

export default function StrategyTrades({ strategy: s, tfLabel, onClose, onShow, onError }: Props) {
  const [tab, setTab] = useState<'trades' | 'signals'>('trades')
  const [period, setPeriod] = useState<Period>('30')
  const [mode, setMode] = useState<'all' | 'paper' | 'demo'>('all')
  const [status, setStatus] = useState<'all' | Trade['status']>('all')
  const [trades, setTrades] = useState<Trade[] | null>(null)
  const [more, setMore] = useState(false)
  const [signals, setSignals] = useState<StrategySignal[] | null>(null)

  useEffect(() => {
    let stop = false
    const load = () => api.trades({ strategy_id: s.id, since: sinceOf(period), limit: PAGE })
      .then((l) => { if (!stop) { setTrades(l); setMore(l.length === PAGE) } }).catch(onError)
    load()
    const id = window.setInterval(load, 10_000)          // les trades en cours se terminent : rafraîchir
    return () => { stop = true; window.clearInterval(id) }
  }, [s.id, period, onError])

  useEffect(() => { if (tab === 'signals') api.signals(s.id, 500).then(setSignals).catch(onError) }, [tab, s.id, onError])

  const loadMore = async () => {
    if (!trades?.length) return
    const older = await api.trades({ strategy_id: s.id, since: sinceOf(period), before: trades[trades.length - 1].entry_time, limit: PAGE }).catch(onError)
    if (older) { setTrades([...trades, ...older]); setMore(older.length === PAGE) }
  }

  const rows = useMemo(() => (trades ?? []).filter((t) => (mode === 'all' || t.mode === mode) && (status === 'all' || t.status === status)), [trades, mode, status])

  const st = useMemo(() => {
    const done = rows.filter((t) => t.status === 'won' || t.status === 'lost')
    const wins = done.filter((t) => t.status === 'won').length
    const pnl = done.reduce((a, t) => a + (t.profit ?? 0), 0)
    const chrono = [...done].sort((a, b) => a.entry_time - b.entry_time)
    const curve: [number, number][] = []
    let run = 0, worstRun = 0, cum = 0
    for (const t of chrono) {
      run = t.status === 'lost' ? run + 1 : 0
      worstRun = Math.max(worstRun, run)
      cum += t.profit ?? 0
      curve.push([t.exit_time ?? t.entry_time, cum])
    }
    const profits = done.map((t) => t.profit ?? 0)
    return { n: rows.length, done: done.length, wins, pnl, avg: done.length ? pnl / done.length : null,
             best: profits.length ? Math.max(...profits) : null, worst: profits.length ? Math.min(...profits) : null,
             worstRun, curve, open: rows.filter((t) => t.status === 'open').length, errors: rows.filter((t) => t.status === 'error').length,
             staked: done.reduce((a, t) => a + t.stake, 0) }
  }, [rows])

  const asOverlay = (list: Trade[]): BacktestTrade[] => list.filter((t) => t.entry_spot != null).map((t) => ({
    time: t.entry_time, side: t.side, entry: t.entry_spot!, exit: t.exit_spot ?? t.entry_spot!, exit_time: t.exit_time ?? t.entry_time,
    won: t.status === 'won', profit: t.profit ?? 0,
  }))

  const exportCsv = () => {
    const head = ['id', 'mode', 'symbole', 'sens', 'mise', 'entree', 'heure_entree', 'sortie', 'heure_sortie', 'statut', 'resultat', 'erreur']
    const lines = rows.map((t) => [t.id, t.mode, t.symbol, t.side === 'CALL' ? 'hausse' : 'baisse', t.stake, t.entry_spot ?? '',
      t.entry_time ? new Date(t.entry_time * 1000).toISOString() : '', t.exit_spot ?? '', t.exit_time ? new Date(t.exit_time * 1000).toISOString() : '',
      STATUS[t.status], t.profit ?? '', (t.error ?? '').replace(/[;\n]/g, ' ')].join(';'))
    const blob = new Blob(['﻿' + [head.join(';'), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `trades_${s.name.replace(/\W+/g, '_')}_${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  return (
    <Modal title={`Trades · ${s.name}`} onClose={onClose}>
      <div className="form trades-modal">
        <p className="muted small">{s.kind_name ?? s.kind} · {s.symbol} · {tfLabel} · mise {s.stake} · actuellement en {s.mode === 'demo' ? 'DÉMO' : 'paper'}</p>
        <div className="tabs sub">
          <button className={tab === 'trades' ? 'on' : ''} onClick={() => setTab('trades')}>Trades</button>
          <button className={tab === 'signals' ? 'on' : ''} onClick={() => setTab('signals')}>Signaux</button>
        </div>

        {tab === 'trades' && (
          <>
            <div className="tb-row filters">
              <select value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
                {Object.entries(PERIODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                <option value="all">Paper + démo</option><option value="paper">Paper</option><option value="demo">Démo</option>
              </select>
              <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
                <option value="all">Tous les statuts</option><option value="won">Gagnés</option><option value="lost">Perdus</option>
                <option value="open">En cours</option><option value="error">Erreurs</option>
              </select>
            </div>
            {trades == null ? <p className="muted">Chargement…</p> : (
              <>
                <div className="stats">
                  <Stat label="Trades" value={String(st.n)} sub={`${st.open} en cours · ${st.errors} erreur(s)`} />
                  <Stat label="Réussite" value={pct(st.done ? st.wins / st.done : null)} sub={`${st.wins} / ${st.done} clôturés`} />
                  <Stat label="Résultat" value={money(st.pnl)} cls={st.pnl >= 0 ? 'up' : 'down'} sub={`misé ${st.staked.toFixed(2)}`} />
                  <Stat label="Moyenne / trade" value={money(st.avg)} sub={`meilleur ${money(st.best)} · pire ${money(st.worst)}`} />
                  <Stat label="Pire série" value={`${st.worstRun} perte(s)`} sub="d'affilée" />
                </div>
                <Equity points={st.curve} />
                <div className="tb-row">
                  <button disabled={!rows.length} onClick={() => { onShow(`Trades ${s.name}`, asOverlay(rows)); onClose() }}>Afficher sur le graphique</button>
                  <button disabled={!rows.length} onClick={exportCsv}>Exporter (CSV)</button>
                  <span className="grow" />
                  <span className="muted small">{rows.length} trade(s) affiché(s)</span>
                </div>
                {rows.length === 0 ? <p className="muted">Aucun trade sur cette période avec ces filtres.</p> : (
                  <div className="table-wrap">
                    <table className="tb-table trades">
                      <thead><tr><th>Entrée</th><th>Mode</th><th>Sens</th><th>Mise</th><th>Prix entrée → sortie</th><th>Sortie</th><th>Statut</th><th>Résultat</th></tr></thead>
                      <tbody>
                        {rows.map((t) => (
                          <tr key={t.id} className="clickable" title={t.error ?? 'Afficher ce trade sur le graphique'}
                              onClick={() => { onShow(`Trade n°${t.id}`, asOverlay([t])); onClose() }}>
                            <td>{dt(t.entry_time)}</td>
                            <td><span className={`badge ${t.mode}`}>{t.mode === 'demo' ? 'DÉMO' : 'PAPER'}</span></td>
                            <td className={t.side === 'CALL' ? 'up' : 'down'}>{t.side === 'CALL' ? '▲ hausse' : '▼ baisse'}</td>
                            <td>{t.stake}</td>
                            <td>{px(t.entry_spot)} → {px(t.exit_spot)}</td>
                            <td>{t.exit_time ? new Date(t.exit_time * 1000).toLocaleTimeString('fr-FR') : '—'}</td>
                            <td className={t.status === 'won' ? 'up' : t.status === 'lost' ? 'down' : t.status === 'error' ? 'warn' : 'muted'}>{STATUS[t.status]}</td>
                            <td className={(t.profit ?? 0) >= 0 ? 'up' : 'down'}>{money(t.profit)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {more && <button onClick={loadMore}>Charger les trades plus anciens</button>}
              </>
            )}
          </>
        )}

        {tab === 'signals' && (
          signals == null ? <p className="muted">Chargement…</p> : signals.length === 0 ? <p className="muted">Aucun signal enregistré.</p> : (
            <>
              <p className="muted small">
                Les 500 derniers signaux : {signals.filter((x) => x.action.startsWith('traded')).length} tradés,
                {' '}{signals.filter((x) => x.action.startsWith('skipped')).length} ignorés (contrôle du risque, contrat déjà ouvert…).
              </p>
              <div className="table-wrap">
                <table className="tb-table trades">
                  <thead><tr><th>Bougie</th><th>Sens</th><th>Prix</th><th>Suite donnée</th></tr></thead>
                  <tbody>
                    {signals.map((x) => {
                      const [what, why] = x.action.split(/:(.*)/s)
                      return (
                        <tr key={x.id}>
                          <td>{dt(x.candle_ts)}</td>
                          <td className={x.side === 'CALL' ? 'up' : 'down'}>{x.side === 'CALL' ? '▲ hausse' : '▼ baisse'}</td>
                          <td>{px(x.price)}</td>
                          <td className={what === 'traded' ? 'up' : 'muted'}>{what === 'traded' ? `tradé (${why})` : what === 'skipped' ? `ignoré : ${why}` : x.action}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )
        )}
      </div>
    </Modal>
  )
}
