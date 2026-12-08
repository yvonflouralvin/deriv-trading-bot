// Robots « RSI/BOL + Hedging » sur le compte simulé (exécutés par l'API, voir services/api/hedgebot.py).
// Aucun ordre n'est envoyé à Deriv.

import { useEffect, useState } from 'react'
import { api, type HedgeBot, type HedgeCycle, type HedgeParams } from './api'
import NumberField from './NumberField'

const DEFAULT_PARAMS: HedgeParams = { rsi: 14, buy: 40, sell: 70, bb: 20, k: 2, tp: 10, trigger: 20, hedge_tp: 10, rearm: 2 }
const TFS: [number, string][] = [[900, 'M15'], [3600, 'H1'], [14400, 'H4']]
const FIELDS: [keyof HedgeParams, string, number, number, number][] = [
  ['rsi', 'Période RSI', 2, 200, 1], ['buy', 'Achat si RSI <', 0, 100, 1], ['sell', 'Vente si RSI >', 0, 100, 1],
  ['bb', 'Période Bollinger', 2, 500, 1], ['k', 'Écarts-types', 0.5, 5, 0.1], ['tp', 'Objectif origine (pips)', 1, 1000, 1],
  ['trigger', 'Hedge à −… pips', 1, 1000, 1], ['hedge_tp', 'Objectif hedge (pips)', 1, 1000, 1], ['rearm', 'Réarmement (pips)', 0, 100, 0.5],
]
const money = (v: number | null | undefined) => (v == null ? '—' : `${v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`)
const when = (t: number | null | undefined) => (t ? new Date(t * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '')
const tfName = (tf: number) => TFS.find((x) => x[0] === tf)?.[1] ?? `${tf}s`
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^\d+ /, '').replace(/^\{"detail":"(.*)"\}$/, '$1')

interface Props { accountId: number; symbol: string; refresh: number }

export default function HedgeBots({ accountId, symbol, refresh }: Props) {
  const [bots, setBots] = useState<HedgeBot[]>([])
  const [creating, setCreating] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [open, setOpen] = useState<number | null>(null)
  const flash = (ok: boolean, text: string) => { setMsg({ ok, text }); window.setTimeout(() => setMsg(null), 5000) }

  useEffect(() => {
    let stop = false
    const load = () => api.hedgeBots(accountId).then((l) => { if (!stop) setBots(l) }).catch(() => {})
    load()
    const id = window.setInterval(load, 3000)
    return () => { stop = true; window.clearInterval(id) }
  }, [accountId, refresh])

  const act = async (f: () => Promise<unknown>, ok: string) => {
    try { await f(); flash(true, ok); setBots(await api.hedgeBots(accountId)) } catch (e) { flash(false, errText(e)) }
  }

  return (
    <>
      <div className="tb-card">
        <p className="muted small">
          Signal RSI/BOL à la clôture de la bougie, position <b>sans stop-loss</b>. À −{DEFAULT_PARAMS.trigger} pips : ordre opposé (hedge) du même volume.
          Hedge à +{DEFAULT_PARAMS.hedge_tp} : fermé et rouvert aussitôt ; hedge qui repasse sous zéro : fermé. Le cycle se termine dès que le total
          (positions fermées + ouvertes, commissions comprises) revient à zéro ou plus. Un seul cycle à la fois par robot.
        </p>
        <p className="down small">Risque : la position d’origine n’a pas de stop. Sans couverture (marché qui revient au-dessus du hedge), la perte n’est pas bornée — seule la liquidation du compte l’arrête.</p>
      </div>
      {msg && <p className={msg.ok ? 'up small' : 'down small'}>{msg.text}</p>}
      <div className="tb-row">
        <span className="tb-title grow">Robots ({bots.length})</span>
        {!creating && <button onClick={() => setCreating(true)}>+ Robot sur {symbol}</button>}
      </div>
      {creating && <CreateForm symbol={symbol} onCancel={() => setCreating(false)}
        onSubmit={(b) => act(async () => { await api.hedgeCreate({ ...b, account_id: accountId }); setCreating(false) }, 'Robot créé')} />}
      {bots.length === 0 && !creating && <p className="muted">Aucun robot sur ce compte.</p>}
      {bots.map((b) => (
        <div className="tb-card" key={b.id}>
          <div className="tb-card-head">
            <strong>#{b.id} {b.symbol}</strong><span className="muted small">&nbsp;{tfName(b.tf)} · {b.volume} lot</span><span className="grow" />
            <span className={b.enabled ? 'up small' : 'muted small'}>{b.enabled ? '● actif' : '○ arrêté'}</span>
          </div>
          {b.cycle ? (
            <p className="small">
              Cycle #{b.cycle.id} en cours : {b.cycle.side === 'buy' ? 'achat' : 'vente'} depuis {when(b.cycle.opened_at)} ·{' '}
              hedges gagnants {b.cycle.hedges_tp}, fermés à zéro {b.cycle.hedges_be}
              {b.cycle.hedge_id ? ' · hedge ouvert' : ''} · {b.cycle.open_positions} position(s) ouverte(s) · total{' '}
              <b className={(b.cycle.total ?? 0) >= 0 ? 'up' : 'down'}>{money(b.cycle.total)}</b>
            </p>
          ) : <p className="muted small">{b.enabled ? 'En attente d’un signal (clôture de bougie).' : 'Aucun cycle en cours.'}</p>}
          <p className="muted small">
            Cycles terminés {b.stats.n} · positifs {b.stats.wins} · résultat <span className={b.stats.total >= 0 ? 'up' : 'down'}>{money(b.stats.total)}</span>
            {' '}· pire cycle {money(b.stats.worst)} · hedges {b.stats.hedges}
          </p>
          <p className="muted small">
            RSI {b.params.rsi} ({b.params.buy}/{b.params.sell}) · BB {b.params.bb}×{b.params.k} · objectif {b.params.tp} · hedge à −{b.params.trigger},
            objectif {b.params.hedge_tp}, réarmement {b.params.rearm} pips
          </p>
          {b.last_error && <p className="down small">Dernière erreur : {b.last_error}</p>}
          <div className="tb-row">
            <button onClick={() => act(() => api.hedgePatch(b.id, { enabled: !b.enabled }), b.enabled ? 'Robot arrêté (le cycle en cours continue d’être géré jusqu’à sa fin)' : 'Robot activé')}>
              {b.enabled ? 'Arrêter' : 'Activer'}</button>
            <button onClick={() => setOpen(open === b.id ? null : b.id)}>{open === b.id ? 'Masquer les cycles' : 'Cycles'}</button>
            <span className="grow" />
            <button disabled={!!b.cycle} title={b.cycle ? 'Impossible pendant un cycle' : 'Retirer le robot (historique conservé)'}
              onClick={() => { if (window.confirm(`Archiver le robot #${b.id} ?`)) act(() => api.hedgeArchive(b.id), 'Robot archivé') }}>Archiver</button>
          </div>
          {open === b.id && <Cycles id={b.id} />}
        </div>
      ))}
    </>
  )
}

function CreateForm({ symbol, onSubmit, onCancel }: { symbol: string; onSubmit: (b: { symbol: string; tf: number; volume: number; params: HedgeParams; enabled: boolean }) => void; onCancel: () => void }) {
  const [tf, setTf] = useState(3600)
  const [volume, setVolume] = useState(0.01)
  const [params, setParams] = useState<HedgeParams>(DEFAULT_PARAMS)
  const [enabled, setEnabled] = useState(true)
  return (
    <div className="tb-card">
      <div className="tb-card-head"><strong>Nouveau robot RSI/BOL + Hedging · {symbol}</strong></div>
      <div className="tb-params">
        <label><span>Unité de temps</span>
          <select value={tf} onChange={(e) => setTf(Number(e.target.value))}>{TFS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label><span>Volume (lots)</span><NumberField min={0.01} max={100} step={0.01} value={volume} onChange={(v) => { if (v != null) setVolume(v) }} /></label>
        {FIELDS.map(([k, label, min, max, step]) => (
          <label key={k}><span>{label}</span>
            <NumberField min={min} max={max} step={step} value={params[k]} onChange={(v) => { if (v != null) setParams({ ...params, [k]: v }) }} /></label>
        ))}
        <label><span>Démarrer tout de suite</span><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /></label>
      </div>
      <div className="tb-row">
        <button onClick={onCancel}>Annuler</button><span className="grow" />
        <button className="buy" onClick={() => onSubmit({ symbol, tf, volume, params, enabled })}>Créer le robot</button>
      </div>
    </div>
  )
}

function Cycles({ id }: { id: number }) {
  const [rows, setRows] = useState<HedgeCycle[] | null>(null)
  useEffect(() => { api.hedgeCycles(id).then(setRows).catch(() => setRows([])) }, [id])
  if (!rows) return <p className="muted small">Chargement…</p>
  if (!rows.length) return <p className="muted small">Aucun cycle.</p>
  return (
    <table className="tb-table">
      <thead><tr><th>Ouvert</th><th>Sens</th><th>Hedges +/0</th><th>Durée</th><th>Fin</th><th>Résultat</th></tr></thead>
      <tbody>
        {rows.map((c) => (
          <tr key={c.id} title={c.detail ?? ''}>
            <td>{when(c.opened_at)}</td><td>{c.side === 'buy' ? 'achat' : 'vente'}</td><td>{c.hedges_tp} / {c.hedges_be}</td>
            <td>{c.closed_at ? `${Math.max(1, Math.round((c.closed_at - c.opened_at) / 60))} min` : 'en cours'}</td>
            <td>{c.close_reason ?? ''}</td>
            <td className={(c.result ?? 0) >= 0 ? 'up' : 'down'}>{c.status === 'open' ? '—' : money(c.result)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
