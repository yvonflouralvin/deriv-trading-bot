// Exploration des réglages d'un indicateur IA (horizon h × bougies en entrée n), calculée par le moteur.
// Méthode (voir services/engine/ai/scan.py) : walk-forward sans données futures, épisodes indépendants (une prédiction
// toutes les h bougies), choix sur les 70 % anciens, confirmation sur les 30 % récents, référence simple, marge à 95 %.

import { useEffect, useMemo, useState } from 'react'
import { api, type AiScan, type AiScanCell } from './api'

const SAME = ['model', 'balance', 'extra', 'ens', 'epochs', 'retrain', 'mem', 'task', 'mtf'] as const
const pc = (v: number | null | undefined, d = 1) => (v == null ? '—' : `${(100 * v).toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })} %`)
const sg = (v: number | null | undefined, d = 1) => (v == null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })} %`)
const day = (s: number) => new Date(s * 1000).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' })

interface Props {
  symbol: string
  tf: number
  params: Record<string, number>     // réglages de l'indicateur (task / mtf compris)
  h: number
  n: number
  onApply: (h: number, n: number) => void
}

export default function AiExplorer(p: Props) {
  const [scan, setScan] = useState<AiScan | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const sig = SAME.map((k) => p.params[k] ?? 0).join('|')

  // dernière exploration pour ces réglages (hors h et n)
  useEffect(() => {
    let live = true
    setScan(null)
    api.aiScans(p.symbol, p.tf).then((l) => {
      const m = l.find((s) => SAME.every((k) => (s.params[k] ?? 0) === (p.params[k] ?? 0) || (k === 'mem' && Math.max(500, p.params.mem ?? 0) === s.params.mem)))
      if (live && m) setScan(m)
    }).catch(() => { /* pas d'exploration */ })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.symbol, p.tf, sig])

  // suivi pendant le calcul
  useEffect(() => {
    if (!scan || scan.status === 'done' || scan.status === 'error') return
    const id = window.setTimeout(() => { api.aiScan(scan.id).then(setScan).catch((e) => setErr(String(e))) }, 5000)
    return () => window.clearTimeout(id)
  }, [scan])

  const start = () => {
    setBusy(true); setErr(null)
    api.aiScanCreate(p.symbol, p.tf, p.params).then(setScan).catch((e) => setErr(String(e).replace(/^Error: \d+ /, ''))).finally(() => setBusy(false))
  }

  const res = scan?.result
  const cells = useMemo(() => new Map((res?.cells ?? []).map((c) => [`${c.h}|${c.n}`, c])), [res])
  const range = (res?.cells[0]?.kind ?? (p.params.task ? 'range' : 'direction')) === 'range'
  // score de choix (70 % anciens) ; plateau = moyenne de la case et de ses voisines
  const score = (c: AiScanCell | undefined) => (c?.sel == null ? null : c.sel)
  const plateau = useMemo(() => {
    if (!res || scan?.status !== 'done') return null
    let best: { h: number; n: number; v: number } | null = null
    res.grid_h.forEach((h, a) => res.grid_n.forEach((n, b) => {
      const v: number[] = []
      for (let i = a - 1; i <= a + 1; i++) for (let j = b - 1; j <= b + 1; j++) {
        const s = score(cells.get(`${res.grid_h[i]}|${res.grid_n[j]}`)); if (s != null) v.push(s)
      }
      if (v.length && score(cells.get(`${h}|${n}`)) != null) {
        const m = v.reduce((x, y) => x + y, 0) / v.length
        if (!best || m > best.v) best = { h, n, v: m }
      }
    }))
    return best as { h: number; n: number; v: number } | null
  }, [res, cells, scan?.status])

  const verdict = (c: AiScanCell | undefined) => {
    if (!c || c.val == null || c.val_ci == null) return ''
    if (range) return c.val - c.val_ci > 0 ? 'meilleure que la fourchette naïve sur la période récente' : 'pas mieux que la fourchette naïve sur la période récente (dans le bruit)'
    const ref = Math.max(0.5, c.ref_val ?? 0.5)
    return c.val - c.val_ci > ref ? 'au-dessus du hasard et de la référence sur la période récente' : 'dans le bruit sur la période récente'
  }
  const color = (c: AiScanCell | undefined) => {
    if (!c || c.val == null) return undefined
    const x = range ? c.val / 5 : (c.val - 0.5) / 0.06         // ±5 % de gain ou ±6 points de justesse = couleur pleine
    const a = Math.min(1, Math.abs(x)) * 0.55
    return x >= 0 ? `rgba(38,166,154,${a})` : `rgba(239,83,80,${a})`
  }
  const line = (lab: string, c: AiScanCell | undefined) => c && (
    <p className="small">
      <b>{lab}</b> h = {c.h}, n = {c.n} : 70 % anciens {range ? sg(c.sel) : pc(c.sel)} → <b>30 % récents {range ? sg(c.val) : pc(c.val)} ± {range ? `${(c.val_ci ?? 0).toFixed(1)} %` : pc(c.val_ci)}</b>
      {' '}({c.val_n} épisodes){range ? ` · zone 80 % : ${pc(c.cov_val)} (naïve ${pc(c.ref_cov_val)})` : ` · référence (${c.ref}) ${pc(c.ref_val)}`} — {verdict(c)}
    </p>
  )

  return (
    <div className="ai-explorer">
      <div className="tb-row">
        <button className="primary" disabled={busy || scan?.status === 'pending' || scan?.status === 'running'} onClick={start}>
          🔎 Explorer les réglages (horizon × bougies en entrée)
        </button>
      </div>
      <p className="muted small">
        Le moteur recalcule l’indicateur pour {(res?.grid_h ?? [1, 3, 6, 12, 24]).length * (res?.grid_n ?? [5, 10, 20, 30]).length} combinaisons
        sur les dernières bougies de cette paire / UT, sans jamais voir le futur. Chaque case : score sur les <b>30 % récents</b>
        {range ? ' (gain de précision par rapport à une fourchette naïve)' : ' (justesse ; 50 % = pièce de monnaie)'}, petit : sur les 70 % anciens.
        On choisit sur les 70 % anciens, on vérifie sur les 30 % récents ; préférer une zone de bonnes cases (plateau) à une case isolée.
        Cliquer une case applique ses réglages.
      </p>
      {err && <p className="error small">{err}</p>}
      {scan && (scan.status === 'pending' || scan.status === 'running') && (
        <p className="small">{scan.status === 'pending' ? 'En attente du moteur…' : `Calcul en cours : ${Math.round(100 * scan.progress)} %`} (quelques minutes)</p>
      )}
      {scan?.status === 'error' && <p className="error small">Exploration en erreur : {scan.error}</p>}
      {res && res.cells.length > 0 && (
        <>
          <p className="muted small">
            {res.eval.toLocaleString('fr-FR')} bougies évaluées, du {day(res.from)} au {day(res.to)}
            {scan?.finished_at ? ` · calculé le ${day(scan.finished_at)}` : ''}
          </p>
          <table className="ai-grid">
            <thead>
              <tr><th>h \ n</th>{res.grid_n.map((n) => <th key={n}>{n}</th>)}{!range && <th title="Règle simple choisie sur les 70 % anciens : le prix continue (ou repart) dans le sens des h dernières bougies">réf.</th>}</tr>
            </thead>
            <tbody>
              {res.grid_h.map((h) => {
                const any = res.grid_n.map((n) => cells.get(`${h}|${n}`)).find(Boolean)
                return (
                  <tr key={h}>
                    <th>{h}</th>
                    {res.grid_n.map((n) => {
                      const c = cells.get(`${h}|${n}`)
                      const cur = h === p.h && n === p.n, pl = plateau && plateau.h === h && plateau.n === n
                      return (
                        <td key={n} style={{ background: color(c) }} className={`${cur ? 'cur' : ''} ${pl ? 'plat' : ''}`}
                            title={c ? `h = ${h}, n = ${n}\n70 % anciens : ${range ? sg(c.sel) : pc(c.sel)} (${c.sel_n} épisodes)\n30 % récents : ${range ? sg(c.val) : pc(c.val)} ± ${range ? `${(c.val_ci ?? 0).toFixed(1)} %` : pc(c.val_ci)} (${c.val_n} épisodes)`
                              + (range ? `\nzone 80 % (récents) : ${pc(c.cov_val)}, naïve ${pc(c.ref_cov_val)}` : `\nréférence (${c.ref}) : ${pc(c.ref_val)}`) : 'en calcul…'}
                            onClick={() => c && p.onApply(h, n)}>
                          {c ? <>{range ? sg(c.val) : pc(c.val)}<small>{range ? sg(c.sel) : pc(c.sel)}</small></> : '…'}
                        </td>
                      )
                    })}
                    {!range && <td className="ref">{any ? pc(any.ref_val) : '…'}</td>}
                  </tr>
                )
              })}
            </tbody>
          </table>
          <p className="muted small">Cadre blanc : réglage actuel · cadre jaune : meilleur plateau choisi sur les 70 % anciens.</p>
          {plateau && line('Meilleur plateau :', cells.get(`${plateau.h}|${plateau.n}`))}
          {line('Réglage actuel :', cells.get(`${p.h}|${p.n}`))}
        </>
      )}
    </div>
  )
}
