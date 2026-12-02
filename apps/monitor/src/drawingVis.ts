import type { Drawing } from 'lightweight-charts-drawing'
import { shownOnTf } from './indicators'

// ---- visibilité des objets par unité de temps ----------------------------------------------------
// Chaque objet peut porter `tfs` (UT en secondes où il est affiché). La bibliothèque de dessin masque un objet
// selon sa matrice `visibility` et l'intervalle du graphique (format TradingView : « 1 », « 240 », « 1D ») ;
// on lui donne donc, pour l'UT affichée, soit aucune matrice (visible), soit une matrice « nulle part ».
const OFF = { on: false, from: 1, to: 1 }
const NOWHERE = { ticks: false, seconds: OFF, minutes: OFF, hours: OFF, days: OFF, weeks: OFF, months: OFF, ranges: false }
export const tvInterval = (tf: number) => (tf % 86400 === 0 ? `${tf / 86400}D` : tf % 60 === 0 ? String(tf / 60) : `${tf}S`)
export type WithTfs = Drawing & { tfs?: number[]; visibility?: unknown }
export function drawingTfs(d: Drawing): number[] | undefined { return (d as WithTfs).tfs }
export function forTf<T extends WithTfs>(d: T, tf: number): T {
  const { visibility: _v, ...rest } = d
  void _v
  return (shownOnTf(d.tfs, tf) ? rest : { ...rest, visibility: NOWHERE }) as T
}
