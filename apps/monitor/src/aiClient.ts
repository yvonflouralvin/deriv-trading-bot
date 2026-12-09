// Côté graphique : demande les probabilités IA au Web Worker et garde les résultats en cache.
// `aiResult` répond tout de suite : le résultat exact s'il est prêt, sinon le dernier résultat de la même série
// (affiché en attendant) ou null ; quand le calcul se termine, l'évènement « ia-pret » demande un nouveau rendu.
//
// Historique d'apprentissage : en plus des bougies affichées, l'outil charge jusqu'à `hist` bougies plus anciennes
// de la même paire / UT (les réseaux apprennent mieux sur beaucoup d'exemples). Elles servent seulement à apprendre ;
// les prédictions et la justesse portent sur les bougies affichées.

import { statsOf, type AiBar, type AiParams, type AiResult } from './ai'
import { api, type Candle } from './api'

export const AI_READY_EVENT = 'ia-pret'

const done = new Map<string, AiResult>()        // résultat exact par clé
const latestBySeries = new Map<string, AiResult>()
const pending = new Set<string>()
let worker: Worker | null = null

// paire et UT du graphique (les indicateurs ne reçoivent que les bougies)
let ctx = { symbol: '', tf: 0 }
export function setAiContext(symbol: string, tf: number) { ctx = { symbol, tf } }
export const aiContext = () => ctx

// ---- bougies d'une AUTRE unité de temps (ex. H4 lue depuis un graphique M5), CLÔTURÉES seulement ----------------
// Les 500 dernières (ou depuis `from` si on remonte plus loin, ex. backtest), rechargées au plus toutes les 60 s ;
// l'évènement « ia-pret » redemande un rendu à l'arrivée.
const otherBars = new Map<string, { bars: Candle[]; at: number; busy: boolean; from: number }>()
export function closedCandles(symbol: string, tf: number, from = Infinity): Candle[] | null {
  if (!symbol) return null
  const key = `${symbol}|${tf}`
  let e = otherBars.get(key)
  if (!e) { e = { bars: [], at: 0, busy: false, from: Infinity }; otherBars.set(key, e) }
  if (!e.busy && (from < e.from || Date.now() - e.at > 60000)) {
    const st = e, want = Math.min(from, st.from)
    st.busy = true; st.at = Date.now()
    ;(async () => {
      let got = await api.candles(symbol, tf, undefined, 500)
      while (got.length && got[0].time > want) {             // remonter l'historique par pages de 5000
        const older = await api.candles(symbol, tf, got[0].time, 5000)
        got = [...older, ...got]
        if (older.length < 5000) break
      }
      st.bars = got; st.from = want
    })().catch((err) => console.warn('bougies de l\'UT supérieure indisponibles', err))
      .finally(() => { st.busy = false; ready() })
  }
  const now = Date.now() / 1000
  return e.at && e.bars.length ? e.bars.filter((x) => x.time + tf <= now) : null
}

// ---- probabilités IA d'une AUTRE unité de temps (ex. IA H4 utilisée comme filtre sur un graphique M5) -----------
// Mêmes probabilités que l'indicateur IA calculé par le moteur sur cette UT ; rafraîchies au plus toutes les 60 s.
interface Series { preds: Map<number, number>; times: number[]; status: string; error: string | null; at: number; busy: boolean; from: number; lastT: number }
const series = new Map<string, Series>()
export function aiServerSeries(symbol: string, tf: number, params: Partial<AiParams>, from: number):
  { times: number[]; preds: Map<number, number>; status: string; error: string | null } | null {
  if (!symbol) return null
  const q: Record<string, number> = {}
  for (const k of SERVER_KEYS) if (params[k] != null) q[k] = params[k] as number
  const key = JSON.stringify([symbol, tf, q])
  let e = series.get(key)
  if (!e) { e = { preds: new Map(), times: [], status: 'pending', error: null, at: 0, busy: false, from: Infinity, lastT: 0 }; series.set(key, e) }
  const wait = e.status === 'ready' && from >= e.from ? 60000 : 15000
  if (!e.busy && (e.at === 0 || Date.now() - e.at > wait)) {
    const st = e
    st.busy = true; st.at = Date.now()
    const start = from < st.from || st.status !== 'ready' ? from : st.lastT + 1
    api.aiPredictions({ symbol, tf, ...q, start }).then((r) => {
      for (const [t, p] of r.predictions) { st.preds.set(t, p); if (t > st.lastT) st.lastT = t }
      st.times = [...st.preds.keys()].sort((a, b) => a - b)
      if (start === from) st.from = Math.min(st.from, from)
      st.status = r.status; st.error = r.error
    }).catch((err) => { st.status = 'error'; st.error = String(err) })
      .finally(() => { st.busy = false; ready() })
  }
  return { times: e.times, preds: e.preds, status: e.status, error: e.error }
}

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

// ---- calcul par le moteur (serveur) ----------------------------------------------------------------
// Les réglages qui changent l'apprentissage sont envoyés à l'API, qui crée la configuration si besoin ;
// le moteur enregistre une probabilité par bougie clôturée. On ne redemande que ce qui manque.
// task = 1 : fourchette de prix ; mtf = 1 : entrées multi-UT (indicateurs « IA multi-UT » et « IA fourchette »)
// task = 2 : objectif avant stop (signal « IA : retournement », objectif `pips`)
const SERVER_KEYS = ['model', 'h', 'n', 'balance', 'extra', 'ens', 'epochs', 'retrain', 'mem', 'task', 'mtf', 'pips'] as const
const STATUS_TEXT: Record<string, string> = {
  pending: 'en attente du moteur…', training: 'apprentissage sur le serveur…',
}
interface Srv { preds: Map<number, number>; quant: Map<number, number[]>; status: string; error: string | null; at: number; busy: boolean; from: number; lastT: number }
const srv = new Map<string, Srv>()

function serverResult(bars: AiBar[], params: Partial<AiParams>): AiResult | null {
  const { symbol, tf } = ctx
  if (!symbol || !tf) return null
  const q: Record<string, number> = {}
  for (const k of SERVER_KEYS) if (params[k] != null) q[k] = params[k] as number
  const key = JSON.stringify([symbol, tf, q])
  let e = srv.get(key)
  if (!e) { e = { preds: new Map(), quant: new Map(), status: 'pending', error: null, at: 0, busy: false, from: Infinity, lastT: 0 }; srv.set(key, e) }
  const first = bars[0].time, last = bars[bars.length - 1].time
  const stale = e.status !== 'ready' || last > e.lastT || first < e.from
  if (!e.busy && stale && Date.now() - e.at > (e.at === 0 ? 0 : 15000)) {
    const st = e
    st.busy = true; st.at = Date.now()
    // tout depuis la 1re bougie affichée la première fois (ou si l'on a remonté le temps), sinon seulement la suite
    const start = first < st.from || st.status !== 'ready' ? first : st.lastT + 1
    api.aiPredictions({ symbol, tf, ...q, start }).then((r) => {
      for (const [t, p, qq] of r.predictions) { st.preds.set(t, p); if (qq) st.quant.set(t, qq); if (t > st.lastT) st.lastT = t }
      if (start === first) st.from = Math.min(st.from, first)
      st.status = r.status; st.error = r.error
    }).catch((err) => { st.status = 'error'; st.error = String(err) })
      .finally(() => { st.busy = false; ready() })
  }
  const prob = bars.map((x) => e.preds.get(x.time) ?? null)
  const status = e.status === 'ready' ? undefined
    : STATUS_TEXT[e.status] ?? (e.error ? `erreur : ${e.error}` : e.status)
  const quant = params.task ? bars.map((x) => e.quant.get(x.time) ?? null) : undefined
  return { prob, stats: statsOf(bars, prob, params.h ?? 6, params.seuil ?? 60), models: 0, status, server: true, quant }
}

/** Probabilités IA pour ces bougies CLÔTURÉES du graphique (voir ai.ts) ; prob[i] correspond à bars[i].
 *  Calculées par le moteur (source = 0, par défaut) ou dans le navigateur (source = 1). */
export function aiResult(bars: AiBar[], params: Partial<AiParams>): AiResult | null {
  if (bars.length < 60) return null
  if ((params.source ?? 0) < 1) return serverResult(bars, params)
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
