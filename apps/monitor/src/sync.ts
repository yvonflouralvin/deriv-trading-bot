// Fenêtres séparées : le graphique dans un onglet du navigateur, la boîte à outils dans un autre.
// - Les préférences (indicateurs, signaux, actif, UT…) sont dans localStorage : l'événement « storage » les
//   propage aux autres onglets, qui les appliquent aussitôt.
// - Ce qui n'existe que dans l'onglet du graphique (objets dessinés, zones, signaux calculés, prix) et les
//   commandes de la boîte à outils vers le graphique passent par un BroadcastChannel.

import type { DrawingKind } from 'lightweight-charts-drawing'
import type { SimOrder, SimPosition } from './api'
import type { ChartHandle } from './Chart'
import type { ProjectionStats } from './projection'
import type { SignalResult } from './signals'
import type { Zone } from './zones'

/** « tout » = graphique + outils (comme avant) ; « graphique » ou « outils » = un seul des deux */
export type View = 'tout' | 'graphique' | 'outils' | 'backtest'

export function currentView(): View {
  const v = new URLSearchParams(window.location.search).get('vue')
  return v === 'graphique' || v === 'outils' || v === 'backtest' ? v : 'tout'
}

export function viewUrl(v: View): string {
  return v === 'tout' ? window.location.pathname : `${window.location.pathname}?vue=${v}`
}

/** commandes transmises entre onglets (la relecture du backtest reste locale à son onglet) */
type RemoteCmd = Exclude<keyof ChartHandle, 'replayTo' | 'showRange'>
export type ChartCmd = { [K in RemoteCmd]: { name: K; args: Parameters<ChartHandle[K]> } }[RemoteCmd] | { name: 'clear'; args: [] }

export type SyncMsg =
  | { type: 'hello' }                                           // un onglet s'ouvre : demande l'état des autres
  | { type: 'chart'; drawings: unknown[]; zones: Zone[]; toolSignals: SignalResult[]; projStats?: ProjectionStats[]; price: number | null; selected: string[]; live: boolean }
  | { type: 'sim'; positions: SimPosition[]; orders: SimOrder[] }
  | { type: 'simSignal' }                                       // événement du trading simulé reçu par le graphique
  | { type: 'tool'; kind: DrawingKind | null }
  | { type: 'overlay'; overlay: unknown }                       // trades d'une stratégie affichés sur le graphique
  | { type: 'cmd'; cmd: ChartCmd }

const channel: BroadcastChannel | null = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('monitor') : null

export function post(m: SyncMsg) {
  try { channel?.postMessage(m) } catch (e) { console.error('synchronisation entre onglets :', e) }
}

export function listen(f: (m: SyncMsg) => void): () => void {
  if (!channel) return () => {}
  const h = (e: MessageEvent<SyncMsg>) => f(e.data)
  channel.addEventListener('message', h)
  return () => channel.removeEventListener('message', h)
}

/** copie « simple » d'un objet (les dessins de la bibliothèque peuvent porter des champs non transmissibles) */
export function plain<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T
}
