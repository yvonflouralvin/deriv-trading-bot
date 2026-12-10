// Réglage des suppresseurs de biais d'un outil de signaux (onglet Signaux et page Backtest).
import { useState } from 'react'
import NumberField from './NumberField'
import { indicatorDef } from './indicators'
import { COND_OPS, SUPP_INDICATORS, lineNames, newSuppressor, suppressorLabel, type SuppCond, type Suppressor } from './suppressors'

function CondEditor({ title, c, onChange }: { title: string; c: SuppCond; onChange: (c: SuppCond) => void }) {
  return (
    <div className="supp-cond">
      <span>{title}</span>
      <select value={c.op} onChange={(e) => onChange({ ...c, op: Number(e.target.value) })}>
        {COND_OPS.map((o, k) => <option key={k} value={k}>{o}</option>)}
      </select>
      {c.op >= 1 && c.op <= 4 && <NumberField step={0.1} value={c.a} onChange={(v) => { if (v != null) onChange({ ...c, a: v }) }} />}
      {(c.op === 3 || c.op === 4) && <NumberField step={0.1} value={c.b} onChange={(v) => { if (v != null) onChange({ ...c, b: v }) }} />}
    </div>
  )
}

export default function SuppressorsEditor({ value, onChange }: { value: Suppressor[] | undefined; onChange: (v: Suppressor[]) => void }) {
  const list = value ?? []
  const [pick, setPick] = useState('rsi')
  const [open, setOpen] = useState<string | null>(null)
  const upd = (uid: string, x: Partial<Suppressor>) => onChange(list.map((s) => (s.uid === uid ? { ...s, ...x } : s)))
  return (
    <div className="supp">
      <div className="tb-title">Suppresseurs de biais ({list.filter((s) => s.on).length})</div>
      <p className="muted small">
        Si, à la clôture de la bougie du signal, un suppresseur est dans une condition « pas d'achat » (ou « pas de vente »),
        le trade n'est pas pris. Il reste marqué (⛔, en gris) et son résultat est compté à part : on voit ce que le filtre a évité… ou manqué.
      </p>
      {list.map((s) => {
        const d = indicatorDef(s.id)
        if (!d) return null
        const names = lineNames(s.id, s.params)
        const isOpen = open === s.uid
        return (
          <div key={s.uid} className={`tb-acc ${isOpen ? 'open' : ''} ${s.on ? '' : 'dim'}`}>
            <div className="tb-item">
              <button className="grow left" onClick={() => setOpen(isOpen ? null : s.uid)}>
                <span className="chev">{isOpen ? '▾' : '▸'}</span> <span className="small">{suppressorLabel(s)}</span>
              </button>
              <button title={s.on ? 'Désactiver' : 'Activer'} onClick={() => upd(s.uid, { on: !s.on })}>{s.on ? '✓' : '○'}</button>
              <button title="Supprimer" onClick={() => onChange(list.filter((x) => x.uid !== s.uid))}>🗑</button>
            </div>
            {isOpen && (
              <div className="tb-card">
                <div className="tb-params">
                  {d.params.map((pr) => (
                    <label key={pr.key} className={pr.options ? 'wide' : undefined}>
                      <span>{pr.label}</span>
                      {pr.options
                        ? <select value={s.params[pr.key] ?? pr.default} onChange={(e) => upd(s.uid, { params: { ...s.params, [pr.key]: Number(e.target.value) } })}>
                            {pr.options.map((o, k) => <option key={k} value={k}>{o}</option>)}
                          </select>
                        : <NumberField min={pr.min} max={pr.max} step={pr.step ?? 1} value={s.params[pr.key] ?? pr.default}
                                       onChange={(v) => { if (v != null) upd(s.uid, { params: { ...s.params, [pr.key]: v } }) }} />}
                    </label>
                  ))}
                </div>
                {names.length > 1 && (
                  <label className="supp-cond"><span>Courbe testée</span>
                    <select value={s.line} onChange={(e) => upd(s.uid, { line: Number(e.target.value) })}>
                      {names.map((n, k) => <option key={k} value={k}>{n}</option>)}
                    </select>
                  </label>
                )}
                <CondEditor title="Pas d'achat si" c={s.noBuy} onChange={(c) => upd(s.uid, { noBuy: c })} />
                <CondEditor title="Pas de vente si" c={s.noSell} onChange={(c) => upd(s.uid, { noSell: c })} />
                {(s.id === 'ia' || s.id === 'ia_mtf') && <p className="muted small">IA : tant que ses probabilités ne sont pas arrivées, elle ne bloque rien.</p>}
              </div>
            )}
          </div>
        )
      })}
      <div className="tb-row">
        <select value={pick} onChange={(e) => setPick(e.target.value)}>
          {SUPP_INDICATORS.map((id) => <option key={id} value={id}>{indicatorDef(id)?.name ?? id}</option>)}
        </select>
        <button onClick={() => { const n = newSuppressor(pick); onChange([...list, n]); setOpen(n.uid) }}>+ Suppresseur</button>
      </div>
    </div>
  )
}
