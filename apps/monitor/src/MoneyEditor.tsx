// Réglage du money management d'un outil de signaux (onglet Signaux et page Backtest), sous les suppresseurs de biais.
import { useState } from 'react'
import NumberField from './NumberField'
import { MONEY_DEFS, hhmm, moneyDef, moneyLabel, newMoneyRule, type MoneyKind, type MoneyRule } from './moneyManagement'

const toMin = (s: string) => { const [h, m] = s.split(':').map(Number); return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null }

/** `account` : dans le backtest, solde / lot / commission sont ceux du backtest (champs masqués) */
export default function MoneyEditor({ value, onChange, account = false }: { value: MoneyRule[] | undefined; onChange: (v: MoneyRule[]) => void; account?: boolean }) {
  const list = value ?? []
  const [pick, setPick] = useState<MoneyKind>('trades')
  const [open, setOpen] = useState<string | null>(null)
  const upd = (uid: string, x: Partial<MoneyRule>) => onChange(list.map((r) => (r.uid === uid ? { ...r, ...x } : r)))
  return (
    <div className="supp">
      <div className="tb-title">Money management ({list.filter((r) => r.on).length})</div>
      <p className="muted small">
        Limites par jour (UTC). Une fois une limite atteinte, plus aucun trade jusqu'au lendemain 00:00. Les signaux refusés
        restent marqués (⛔) et leur résultat est compté à part, comme pour les suppresseurs.
      </p>
      {list.map((r) => {
        const d = moneyDef(r.kind)
        const p = { ...Object.fromEntries(d.params.map((x) => [x.key, x.default])), ...r.params }
        const isOpen = open === r.uid
        const set = (k: string, v: number) => upd(r.uid, { params: { ...r.params, [k]: v } })
        const shown = d.params.filter((x) => !(account && ['solde', 'lot', 'comm'].includes(x.key)) && !(r.kind === 'loss' && !p.mode && ['solde', 'lot', 'comm'].includes(x.key)))
        return (
          <div key={r.uid} className={`tb-acc ${isOpen ? 'open' : ''} ${r.on ? '' : 'dim'}`}>
            <div className="tb-item">
              <button className="grow left" onClick={() => setOpen(isOpen ? null : r.uid)}>
                <span className="chev">{isOpen ? '▾' : '▸'}</span> <span className="small">{moneyLabel(r)}</span>
              </button>
              <button title={r.on ? 'Désactiver' : 'Activer'} onClick={() => upd(r.uid, { on: !r.on })}>{r.on ? '✓' : '○'}</button>
              <button title="Supprimer" onClick={() => onChange(list.filter((x) => x.uid !== r.uid))}>🗑</button>
            </div>
            {isOpen && (
              <div className="tb-card">
                <p className="muted small">{d.description}</p>
                <div className="tb-params">
                  {r.kind === 'hours'
                    ? (['deb', 'fin'] as const).map((k) => (
                        <label key={k}><span>{k === 'deb' ? 'De (UTC)' : 'À (UTC)'}</span>
                          <input type="time" step={60} value={hhmm(p[k])} onChange={(e) => { const m = toMin(e.target.value); if (m != null) set(k, k === 'fin' && m === 0 ? 1440 : m) }} />
                        </label>
                      ))
                    : shown.map((pr) => (
                        <label key={pr.key} className={pr.options ? 'wide' : undefined}>
                          <span>{pr.label}</span>
                          {pr.options
                            ? <select value={p[pr.key]} onChange={(e) => set(pr.key, Number(e.target.value))}>
                                {pr.options.map((o, k) => <option key={k} value={k}>{o}</option>)}
                              </select>
                            : <NumberField min={pr.min} max={pr.max} step={pr.step ?? 1} value={p[pr.key]} onChange={(v) => { if (v != null) set(pr.key, v) }} />}
                        </label>
                      ))}
                </div>
                {r.kind === 'loss' && account && p.mode === 1 && <p className="muted small">Solde, lot et commission : ceux du backtest.</p>}
              </div>
            )}
          </div>
        )
      })}
      <div className="tb-row">
        <select value={pick} onChange={(e) => setPick(e.target.value as MoneyKind)}>
          {MONEY_DEFS.map((d) => <option key={d.kind} value={d.kind}>{d.name}</option>)}
        </select>
        <button onClick={() => { const n = newMoneyRule(pick); onChange([...list, n]); setOpen(n.uid) }}>+ Règle</button>
      </div>
    </div>
  )
}
