// Réglage de la loss optimisation d'un outil de signaux (onglet Signaux et page Backtest), sous le money management.
import NumberField from './NumberField'
import { LOSS_OPT_DEFAULT, type LossOpt } from './lossOpt'

/** `unit` / `scale` : unité affichée pour la distance (pips de l'outil, ou points dans le backtest : valeur = pips × scale) */
export default function LossOptEditor({ value, onChange, unit = 'pips', scale = 1 }:
  { value: LossOpt | undefined; onChange: (v: LossOpt | undefined) => void; unit?: string; scale?: number }) {
  const v = value
  const round = (x: number) => Math.round(x * 1e6) / 1e6
  return (
    <div className="supp">
      <div className="tb-title">Loss optimisation {v?.on ? '(hedge partiel)' : '(inactive)'}</div>
      <p className="muted small">
        Quand le trade part en perte de la distance choisie, une position opposée s'ouvre avec un % du lot, et un objectif
        et un stop égaux à cette distance. Objectif atteint : elle est fermée et une nouvelle s'ouvre aussitôt dans le même
        sens. Stop atteint : elle est fermée, une nouvelle s'ouvrira si le prix revient à son niveau d'ouverture. Le trade
        principal garde son objectif et son stop ; à sa fermeture, le hedge ouvert est fermé aussi.
      </p>
      {!v
        ? <button onClick={() => onChange({ ...LOSS_OPT_DEFAULT })}>+ Activer (hedge partiel)</button>
        : (
          <>
            <div className="tb-item">
              <span className="grow small">Hedge à −{round(v.dist * scale)} {unit}, {v.pct} % du lot</span>
              <button title={v.on ? 'Désactiver' : 'Activer'} onClick={() => onChange({ ...v, on: !v.on })}>{v.on ? '✓' : '○'}</button>
              <button title="Supprimer" onClick={() => onChange(undefined)}>🗑</button>
            </div>
            <div className="tb-params">
              <label><span>Distance ({unit}) : déclenchement, objectif et stop du hedge</span>
                <NumberField min={0} step={1} value={round(v.dist * scale)} onChange={(x) => { if (x != null && x > 0) onChange({ ...v, dist: x / scale }) }} /></label>
              <label><span>Taille du hedge (% du lot du trade)</span>
                <NumberField min={1} max={500} step={5} value={v.pct} onChange={(x) => { if (x != null && x > 0) onChange({ ...v, pct: x }) }} /></label>
            </div>
          </>
        )}
    </div>
  )
}
