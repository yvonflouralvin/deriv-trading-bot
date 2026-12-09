// Web Worker : apprentissage des réseaux IA hors du fil principal (le graphique reste fluide).
import { walkForward, type AiBar, type AiParams } from './ai'

self.onmessage = (e: MessageEvent<{ key: string; bars: AiBar[]; params: Partial<AiParams>; from: number }>) => {
  const { key, bars, params, from } = e.data
  try {
    const t0 = performance.now()
    const r = walkForward(bars, params, from)
    r.prob = r.prob.slice(from)          // seulement les bougies affichées (l'historique ancien sert à apprendre)
    self.postMessage({ key, result: r, ms: Math.round(performance.now() - t0) })
  } catch (err) {
    self.postMessage({ key, error: String(err) })
  }
}
