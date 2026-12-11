// Panneau « Réussites / échecs » du backtest : gagnants et perdants comparés condition par condition.
import { useMemo, useState } from 'react'
import type { Candle } from './api'
import type { ToolSignal } from './signals'
import { analyze, avoidRule, decisions, type Avoid, type Cell } from './btAnalysis'
import type { Suppressor } from './suppressors'
import { hhmm, type MoneyRule } from './moneyManagement'
import { usd } from './instruments'

const pc = (v: number) => `${(100 * v).toLocaleString('fr-FR', { maximumFractionDigits: 0 })} %`
const $ = (v: number) => (Number.isFinite(v) ? usd(v) : '—')
const d2 = (v: number) => v.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function avoidText(a: Avoid): string {
  if (a.kind === 'hours') return `Ne trader que de ${hhmm(a.deb)} à ${hhmm(a.fin)} (money management)`
  if (a.kind === 'move') return `Suppresseur : pas d’achat si le prix a déjà monté de plus de ${a.x} ATR sur 24 bougies, pas de vente s’il a déjà baissé d’autant`
  if (a.kind === 'rsi') return `Suppresseur : pas de trade si RSI 14 entre ${a.a} et ${a.b}`
  return a.against ? 'Suppresseur : pas d’achat sous la MM50, pas de vente au-dessus' : 'Suppresseur : pas d’achat au-dessus de la MM50, pas de vente en dessous'
}

/** `exits` / `money` : tous les trades clôturés du backtest ; seuls les `count` premiers (déjà joués) sont analysés */
export default function BtAnalysisPanel({ bars, tf, exits, money, count, onSuppressor, onMoney }: {
  bars: Candle[]; tf: number; exits: ToolSignal[]; money: number[]; count: number
  onSuppressor: (s: Suppressor) => void; onMoney: (r: MoneyRule) => void
}) {
  const [done, setDone] = useState<string | null>(null)
  const a = useMemo(() => analyze(decisions(bars, tf, exits.slice(0, count), money.slice(0, count))), [bars, tf, exits, money, count])

  function apply(av: Avoid) {
    const x = avoidRule(av)
    if ('money' in x) onMoney(x.money); else onSuppressor(x.suppressor)
    setDone(`${avoidText(av)} — ajouté aux réglages : relancez le backtest pour le vérifier.`)
  }

  if (a.n < 10) return <p className="muted small">Pas assez de trades clôturés pour comparer (au moins 10, idéalement plusieurs centaines).</p>
  const falsePos = Math.round(a.tested * 0.05)
  return (
    <div className="bt-ana">
      <p className="muted small">
        {a.n} décisions (un trade avec ses hedges, ou un cycle de hedging, compte pour une). Période ancienne = 70 % des
        décisions, récente = 30 % (à partir du {new Date(a.split * 1000).toLocaleDateString('fr-FR')}). Résultat net en $,
        commission comprise ; conditions connues à la clôture de la bougie du signal.
      </p>
      {a.n < 300 && <p className="small bt-warn">⚠ Moins de 300 décisions : les écarts entre cases sont surtout du hasard.</p>}
      <table className="tb-table bt-ana-t">
        <thead><tr><th>Condition</th><th>n</th><th>Gagnants</th><th>Net / décision</th><th>Ancien → récent</th><th></th></tr></thead>
        <tbody>
          <tr className="bt-ana-all"><td>Toutes</td><td>{a.n}</td><td>{pc(a.all.win)}</td><td>{$(a.all.mean)} <span className="muted">± {d2(a.all.meanCi)}</span></td>
            <td>{$(a.all.old)} → {$(a.all.rec)}</td><td></td></tr>
          {a.conds.filter((c) => c.cells.length > 0).map((c) => [
            <tr key={c.key} className="bt-ana-h"><td colSpan={6}>{c.title}</td></tr>,
            ...c.cells.map((x: Cell, k) => (
              <tr key={`${c.key}-${k}`} className={x.flag === 'mieux' ? 'bt-ana-good' : x.flag === 'pire' ? 'bt-ana-bad' : undefined}>
                <td>{x.label}</td>
                <td>{x.n}</td>
                <td>{pc(x.win)} <span className="muted">± {pc(x.winCi)}</span></td>
                <td className={x.mean >= 0 ? 'up' : 'down'}>{$(x.mean)} <span className="muted">± {d2(x.meanCi)}</span></td>
                <td>{$(x.old.mean)} → {$(x.rec.mean)}</td>
                <td>
                  {x.flag && <span title="Écart à l'ensemble plus grand que la marge d'erreur, et dans le même sens sur les deux périodes">{x.flag === 'mieux' ? '▲' : '▼'}</span>}
                  {x.avoid && x.flag === 'pire' && <button className="small" title={avoidText(x.avoid)} onClick={() => apply(x.avoid!)}>Éviter</button>}
                </td>
              </tr>
            )),
          ])}
        </tbody>
      </table>
      {done && <p className="small up">{done}</p>}
      <p className="muted small">
        ▲ / ▼ : la case fait mieux / moins bien que l'ensemble, au-delà de la marge d'erreur et sur les deux périodes.{' '}
        {a.tested} cases testées : par pur hasard, on s'attend à environ {Math.max(1, falsePos)} case{falsePos > 1 ? 's' : ''} marquée{falsePos > 1 ? 's' : ''} à tort.
        Une condition n'est crédible qu'en tenant aussi sur d'autres actifs et une autre période. « Éviter » ajoute la règle
        aux réglages (suppresseur ou tranche horaire) : relancez pour vérifier, de préférence sur une autre période.
      </p>
      {a.model
        ? (
          <p className="small">
            <strong>Modèle (régression logistique, toutes les conditions ensemble)</strong> : appris sur l'ancien, noté sur les {a.model.nTest} décisions
            récentes. AUC {d2(a.model.auc)} ; même modèle appris sur des résultats mélangés : {d2(a.model.nullAuc)} ± {d2(1.96 * a.model.nullSd)}.{' '}
            {a.model.auc > a.model.nullAuc + 1.96 * a.model.nullSd
              ? 'Au-dessus du hasard : une combinaison semble aider, à confirmer sur une autre période.'
              : 'Dans la fourchette du hasard : les conditions ensemble ne séparent pas gagnants et perdants.'}
            <span className="muted"> (AUC 0,5 = hasard, 1 = sépare parfaitement.)</span>
          </p>
        )
        : <p className="muted small">Modèle : il faut au moins 60 décisions anciennes et 25 récentes.</p>}
    </div>
  )
}
