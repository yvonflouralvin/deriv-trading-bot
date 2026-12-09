// Côté graphique : demande les probabilités IA au Web Worker et garde les résultats en cache.
// `aiResult` répond tout de suite : le résultat exact s'il est prêt, sinon le dernier résultat de la même série
// (affiché en attendant) ou null ; quand le calcul se termine, l'évènement « ia-pret » demande un nouveau rendu.
//
// Historique d'apprentissage : en plus des bougies affichées, l'outil charge jusqu'à `hist` bougies plus anciennes
// de la même paire / UT (les réseaux apprennent mieux sur beaucoup d'exemples). Elles servent seulement à apprendre ;
// les prédictions et la justesse portent sur les bougies affichées.

import type { AiBar, AiParams, AiResult } from './ai'
import { api, type Candle } from './api'

export const AI_READY_EVENT = 'ia-pret'

const done = new Map<string, AiResult>()        // résultat exact par clé
const latestBySeries = new Map<string, AiResult>()
const pending = new Set<string>()
let worker: Worker | null = null

// paire et UT du graphique (les indicateurs ne reçoivent que les bougies)
let ctx = { symbol: '', tf: 0 }
export function setAiContext(symbol: string, tf: number) { ctx = { symbol, tf } }

// historique ancien par paire / UT : bougies triées, et « plus rien avant » quand la base est épuisée
const older = new Map<string, { bars: Candle[]; exhausted: boolean; loading: boolean }>()

const ready = () => window.dispatchEvent(new Event(AI_READY_EVENT))

/** Bougies antérieures à `before` (jusqu'à `want`), chargées par pages de 5 000 ; null pendant le chargement. */
function olderBars(symbol: string, tf: number, before: number, want: number): Candle[] | null {
  const key = `${symbol}|${tf}`
  let h = older.get(key)
  if (!h) { h = { bars: [], exhausted: false, loading: false }; older.set(key, h) }
  const have = h.bars.filter((x) => x.time < before)
  if (have.length >= want || h.exhausted) return have.slice(-want)
  if (!h.loading) {
    h.loading = true
    const st = h
    const load = async () => {
      try {
        let cursor = Math.min(before, st.bars[0]?.time ?? before)
        while (!st.exhausted && st.bars.filter((x) => x.time < before).length < want) {
          const got = await api.candles(symbol, tf, cursor, 5000)
          if (got.length < 5000) st.exhausted = true
          if (!got.length) break
          const m = new Map(st.bars.map((x) => [x.time, x]))
          for (const x of got) m.set(x.time, x)
          st.bars = [...m.values()].sort((a, b) => a.time - b.time)
          cursor = st.bars[0].time
        }
      } catch (err) {
        console.warn('IA : historique d\'apprentissage indisponible', err)
        st.exhausted = true
      } finally {
        st.loading = false
        ready()
      }
    }
    void load()
  }
  return null
}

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
    ready()
  }
  return worker
}

const plain = (x: AiBar): AiBar => ({ time: x.time, open: x.open, high: x.high, low: x.low, close: x.close })

/** Probabilités IA pour ces bougies CLÔTURÉES du graphique (voir ai.ts) ; prob[i] correspond à bars[i]. */
export function aiResult(bars: AiBar[], params: Partial<AiParams>): AiResult | null {
  if (bars.length < 60) return null
  const f = bars[0], l = bars[bars.length - 1], { symbol, tf } = ctx
  // le seuil ne change pas l'apprentissage, mais il change la « justesse confiante » : il fait partie de la clé
  const series = JSON.stringify([symbol, tf, params, f.time, f.close, bars[1].close])
  const want = Math.max(0, Math.round(params.hist ?? 0))
  let old: Candle[] = []
  if (want > 0 && symbol && tf) {
    const got = olderBars(symbol, tf, f.time, want)
    if (got == null) return latestBySeries.get(series) ?? null      // historique en cours de chargement
    old = got
  }
  const key = `${series}#${old.length}|${old[0]?.time ?? 0}|${bars.length}|${l.time}|${l.close}`
  const r = done.get(key)
  if (r) return r
  const w = getWorker()
  if (w && !pending.has(key)) {
    pending.add(key)
    w.postMessage({ key, params, from: old.length, bars: [...old.map(plain), ...bars.map(plain)] })
  }
  return latestBySeries.get(series) ?? null
}
