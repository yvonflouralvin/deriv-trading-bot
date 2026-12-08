// Côté graphique : demande les probabilités IA au Web Worker et garde les résultats en cache.
// `aiResult` répond tout de suite : le résultat exact s'il est prêt, sinon le dernier résultat de la même série
// (affiché en attendant) ou null ; quand le calcul se termine, l'évènement « ia-pret » demande un nouveau rendu.

import type { AiBar, AiParams, AiResult } from './ai'

export const AI_READY_EVENT = 'ia-pret'

const done = new Map<string, AiResult>()        // résultat exact par clé
const latestBySeries = new Map<string, AiResult>()
const pending = new Set<string>()
let worker: Worker | null = null

function getWorker(): Worker | null {
  if (worker) return worker
  if (typeof Worker === 'undefined') return null
  worker = new Worker(new URL('./ai.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (e: MessageEvent<{ key: string; result?: AiResult; error?: string }>) => {
    const { key, result, error } = e.data
    pending.delete(key)
    if (error || !result) { console.warn('IA : échec du calcul', error); return }
    if (done.size > 50) done.clear()
    done.set(key, result)
    latestBySeries.set(key.split('#')[0], result)
    window.dispatchEvent(new Event(AI_READY_EVENT))
  }
  return worker
}

/** Probabilités IA pour ces bougies CLÔTURÉES (voir ai.ts). */
export function aiResult(bars: AiBar[], params: Partial<AiParams>): AiResult | null {
  if (bars.length < 60) return null
  const f = bars[0], l = bars[bars.length - 1]
  // le seuil ne change pas l'apprentissage, mais il change la « justesse confiante » : il fait partie de la clé
  const series = JSON.stringify([params, f.time, f.close, bars[1].close])
  const key = `${series}#${bars.length}|${l.time}|${l.close}`
  const r = done.get(key)
  if (r) return r
  const w = getWorker()
  if (w && !pending.has(key)) {
    pending.add(key)
    w.postMessage({ key, params, bars: bars.map((x) => ({ time: x.time, open: x.open, high: x.high, low: x.low, close: x.close })) })
  }
  return latestBySeries.get(series) ?? null
}
