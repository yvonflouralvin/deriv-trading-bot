// Web Worker : apprentissage des réseaux IA hors du fil principal (le graphique reste fluide).
import { walkForward, type AiBar, type AiParams } from './ai'

self.onmessage = (e: MessageEvent<{ key: string; bars: AiBar[]; params: Partial<AiParams> }>) => {
  const { key, bars, params } = e.data
  try {
    const t0 = performance.now()
    const r = walkForward(bars, params)
    self.postMessage({ key, result: r, ms: Math.round(performance.now() - t0) })
  } catch (err) {
    self.postMessage({ key, error: String(err) })
  }
}
