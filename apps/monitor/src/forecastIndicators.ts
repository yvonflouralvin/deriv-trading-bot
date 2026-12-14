// Indicateurs « prévoir ce qui est prévisible » (déc. 2026) : ils ne cherchent pas le SENS du prochain mouvement
// (nos évaluations montrent qu'il est imprévisible avec la forme des bougies), mais sa TAILLE, la probabilité
// d'atteindre un niveau, et le régime du marché (tendance / oscillation / hasard). Chacun affiche son propre score,
// mesuré sur l'historique chargé, pour qu'on voie s'il tient ses promesses.
// Tout est causal : la valeur à la bougie i n'utilise que les bougies 0..i (le score, lui, compare au futur connu).

import type { Candle } from './api'
import type { IndicatorLine, IndicatorOutput } from './indicators'
import { aiContext } from './aiClient'
import { pipSize } from './instruments'

type Num = number | null
const pct = (v: number) => `${(100 * v).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} %`
const fr = (v: number, d = 1) => v.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })
const pipNow = () => pipSize(aiContext().symbol || 'frxEURUSD')

function lineOf(name: string, color: string, bars: Candle[], vals: Num[], extra: Partial<IndicatorLine> = {}): IndicatorLine {
  return { name, color, kind: 'line', data: vals.flatMap((v, i) => (v == null || !Number.isFinite(v) ? [] : [{ time: bars[i].time, value: v }])), ...extra }
}

/** pas de temps des bougies (secondes) : le plus petit écart récent (les week-ends ne comptent pas) */
function stepOf(b: Candle[]): number {
  const s = b.slice(-8).map((x, i, a) => (i ? x.time - a[i - 1].time : Infinity))
  return Math.min(...s) || 60
}

/** écart-type par bougie des variations de clôture, sur une fenêtre glissante (moyenne des carrés, sans retirer la moyenne) */
function rollingSigma(b: Candle[], n: number): Num[] {
  const out: Num[] = []
  let s = 0
  for (let i = 0; i < b.length; i++) {
    const d = i ? b[i].close - b[i - 1].close : 0
    s += d * d
    if (i > n) { const e = b[i - n].close - b[i - n - 1].close; s -= e * e }
    out.push(i >= n ? Math.sqrt(Math.max(s, 0) / n) : null)
  }
  return out
}

// ---- mouvement brownien sans dérive (= le hasard) -------------------------------------------------------
const normCdf = (x: number) => {
  // approximation d'Abramowitz-Stegun (erreur < 1e-7)
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const d = 0.3989423 * Math.exp(-x * x / 2)
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return x > 0 ? 1 - p : p
}

/** probabilité de toucher +a (avant −b) dans un temps de variance v = σ²·N, partant de 0 ; b = 0 : pas de barrière basse */
export function probHitFirst(a: number, b: number, v: number): number {
  if (a <= 0) return 1
  if (v <= 0) return 0
  if (b <= 0) return 2 * (1 - normCdf(a / Math.sqrt(v)))                // une seule barrière : principe de réflexion
  // deux barrières : solution de l'équation de la chaleur sur [0, L], départ à x = b de la barrière basse
  const L = a + b, x = b
  let u = x / L
  for (let k = 1; k <= 400; k++) {
    const e = Math.exp(-v * k * k * Math.PI * Math.PI / (2 * L * L))
    if (e < 1e-10) break
    u -= (2 * (k % 2 ? 1 : -1) / (k * Math.PI)) * Math.sin(k * Math.PI * x / L) * e
  }
  return Math.min(1, Math.max(0, u))
}

// ---- 1. probabilité de toucher : la référence « hasard » d'un trade ----------------------------------------
export function touchProb(b: Candle[], p: Record<string, number>, c: string[]): IndicatorOutput {
  const pip = pipNow(), tp = p.tp * pip, sl = p.sl * pip, N = Math.max(1, Math.round(p.n))
  const sig = rollingSigma(b, p.vol)
  const up: Num[] = [], dn: Num[] = []
  for (let i = 0; i < b.length; i++) {
    const s = sig[i]
    if (s == null || s <= 0) { up.push(null); dn.push(null); continue }
    const v = s * s * N
    up.push(tp > 0 ? 100 * probHitFirst(tp, sl, v) : null)
    dn.push(sl > 0 ? 100 * probHitFirst(sl, tp, v) : null)
  }
  // score : sur l'historique, ce qui est réellement arrivé dans les N bougies suivantes (achat à la clôture)
  let n = 0, sumP = 0, hit = 0, sumQ = 0, stop = 0
  for (let i = 0; i + N < b.length; i++) {
    if (up[i] == null && dn[i] == null) continue
    const e = b[i].close
    let res = 0                                   // 1 = objectif d'abord, −1 = stop d'abord, 0 = aucun (ou les deux dans la même bougie)
    for (let j = i + 1; j <= i + N; j++) {
      const hu = tp > 0 && b[j].high >= e + tp, hd = sl > 0 && b[j].low <= e - sl
      if (hu && hd) { res = 0; break }
      if (hu) { res = 1; break }
      if (hd) { res = -1; break }
    }
    n++
    sumP += (up[i] ?? 0) / 100; sumQ += (dn[i] ?? 0) / 100
    if (res === 1) hit++
    if (res === -1) stop++
  }
  const both = tp > 0 && sl > 0
  const be = both ? (p.sl + p.cost) / (p.tp + p.sl) : null      // % de gagnants nécessaire, frais compris
  const lines: IndicatorLine[] = []
  const score = n ? ` · annoncé ${pct(sumP / n)}, arrivé ${pct(hit / n)} (${n.toLocaleString('fr-FR')} bougies)` : ''
  if (tp > 0) lines.push(lineOf(`Objectif +${fr(p.tp, 0)} touché ${both ? 'avant le stop ' : ''}en ${N} bougies${score}`, c[0], b, up, { width: 2 }))
  if (sl > 0) lines.push(lineOf(`Stop −${fr(p.sl, 0)} touché ${both ? 'avant l’objectif ' : ''}en ${N} bougies`
    + (n ? ` · annoncé ${pct(sumQ / n)}, arrivé ${pct(stop / n)}` : ''), c[1], b, dn))
  if (both && be != null) {
    const ref = p.sl / (p.tp + p.sl)
    lines[0].name += ` · hasard (sans limite de temps) : ${pct(ref)} des trades clos gagnants ; frais compris il en faut ${pct(be)}`
  }
  return { lines, levels: both ? [100 * p.sl / (p.tp + p.sl), 100 * (be ?? 0)] : [50], precision: 1 }
}

// ---- 2. cône de mouvement attendu ---------------------------------------------------------------------------
export function moveCone(b: Candle[], p: Record<string, number>, c: string[]): IndicatorOutput {
  const pip = pipNow(), N = Math.max(1, Math.round(p.n)), tf = stepOf(b)
  const lines: IndicatorLine[] = [
    { name: `Cône ${N} bougies : 95 % haut`, color: c[1], kind: 'line', data: [], dashed: true, hideLabel: true },
    { name: '68 % haut', color: c[0], kind: 'line', data: [], hideLabel: true },
    { name: '68 % bas', color: c[0], kind: 'line', data: [], hideLabel: true },
    { name: '95 % bas', color: c[1], kind: 'line', data: [], dashed: true, hideLabel: true },
  ]
  if (b.length < 60) return { lines }
  // profil horaire : variance moyenne de chaque créneau de la journée (UT < 1 jour), apprise au fil de l'eau (causal)
  const useProfile = p.profile > 0 && tf < 86400
  const slots = useProfile ? Math.max(1, Math.round(86400 / tf)) : 1
  const sumSq = new Float64Array(slots), cnt = new Float64Array(slots)
  let totSq = 0, totN = 0
  const slot = (t: number) => (useProfile ? Math.floor((((t % 86400) + 86400) % 86400) / tf) % slots : 0)
  const factor2 = (s: number) => (cnt[s] >= 5 && totSq > 0 ? (sumSq[s] / cnt[s]) / (totSq / totN) : 1)
  // variance « désaisonnalisée » sur 3 horizons (court, moyen, long), moyennée à parts égales (pas de réglage fin)
  const W = [12, 48, 240], acc = W.map(() => ({ s: 0, q: [] as number[] }))
  const half = new Map<number, { c: number; sd: number; s68: number; s95: number }>()   // prévision visant l'heure t
  // calage : les vrais écarts ont des queues plus épaisses qu'une courbe en cloche ; on apprend, au fil de l'eau,
  // combien d'écarts-types contiennent réellement 68 % et 95 % des écarts passés (histogramme de |écart| / sd)
  const BINS = 800, BW = 0.01, hist = new Float64Array(BINS)
  let hn = 0
  const zq = (q: number, def: number) => {
    if (hn < 200) return def
    let acc = 0
    for (let k = 0; k < BINS; k++) { acc += hist[k]; if (acc >= q * hn) return (k + 1) * BW }
    return BINS * BW
  }
  let n = 0, in68 = 0, in95 = 0, width = 0, last: { c: number; v: number[]; t: number; z68: number; z95: number } | null = null
  for (let i = 1; i < b.length; i++) {
    const d = b[i].close - b[i - 1].close, s = slot(b[i].time)
    // mesure des prévisions qui visaient cette bougie
    const f = half.get(b[i].time)
    if (f) {
      n++; const e = Math.abs(b[i].close - f.c); if (e <= f.s68) in68++; if (e <= f.s95) in95++; width += f.s68
      if (f.sd > 0 && p.calib > 0) { hist[Math.min(BINS - 1, Math.floor(e / f.sd / BW))]++; hn++ }
    }
    // apprentissage du profil puis de la variance (la bougie i est clôturée : elle est connue)
    const f2 = factor2(s), r2 = (d * d) / Math.max(f2, 0.05)
    sumSq[s] += d * d; cnt[s]++; totSq += d * d; totN++
    acc.forEach((a, k) => { a.q.push(r2); a.s += r2; if (a.q.length > W[k]) a.s -= a.q.shift()! })
    if (acc[0].q.length < W[0]) continue
    const base = acc.reduce((m, a) => m + a.s / a.q.length, 0) / acc.length
    // variance cumulée sur les N prochaines bougies, créneau par créneau
    const cum: number[] = []
    let v = 0
    for (let j = 1; j <= N; j++) { v += base * factor2(slot(b[i].time + j * tf)); cum.push(v) }
    const sd = Math.sqrt(v), z68 = p.calib > 0 ? zq(0.6827, 1) : 1, z95 = p.calib > 0 ? zq(0.9545, 1.96) : 1.96
    // on trace la prévision à l'heure qu'elle vise (N bougies plus loin) ; les week-ends décalent : on cible la N-ième bougie réelle
    const target = i + N < b.length ? b[i + N].time : null
    if (target != null) half.set(target, { c: b[i].close, sd, s68: z68 * sd, s95: z95 * sd })
    last = { c: b[i].close, v: cum, t: b[i].time, z68, z95 }
  }
  for (const [t, f] of [...half.entries()].sort((x, y) => x[0] - y[0])) {
    lines[0].data.push({ time: t, value: f.c + f.s95 }); lines[1].data.push({ time: t, value: f.c + f.s68 })
    lines[2].data.push({ time: t, value: f.c - f.s68 }); lines[3].data.push({ time: t, value: f.c - f.s95 })
  }
  // à droite : le cône qui part de la dernière bougie
  if (last) {
    const L = last
    const lastT = b[b.length - 1].time
    lines.forEach((l) => { l.data = l.data.filter((x) => x.time <= lastT) })
    const z = [L.z95, L.z68, -L.z68, -L.z95]
    lines.forEach((l, k) => {
      l.data.push({ time: lastT, value: L.c })
      L.v.forEach((v, j) => l.data.push({ time: lastT + (j + 1) * tf, value: L.c + z[k] * Math.sqrt(v) }))
      const m = new Map(l.data.map((x) => [x.time, x])); l.data = [...m.values()].sort((x, y) => x.time - y.time)
    })
    const sd = Math.sqrt(L.v[L.v.length - 1]) / pip
    lines[0].name = `Cône ${N} bougies · maintenant : ±${fr(L.z68 * sd)} pips (68 %), ±${fr(L.z95 * sd)} pips (95 %)`
      + (p.cost > 0 ? ` = ${fr(L.z68 * sd / p.cost)} × les frais` : '')
      + (n ? ` · dans la zone 68 % : ${pct(in68 / n)}, 95 % : ${pct(in95 / n)} (${n.toLocaleString('fr-FR')}) · largeur moyenne ±${fr(width / n / pip)} pips` : '')
  }
  return { lines }
}

// ---- 3. régime : tendance, oscillation ou hasard (ratio de variance) ------------------------------------------
/** ratio de variance glissant : variance des variations sur q bougies / (q × variance sur 1 bougie). 1 = hasard. */
export function varianceRatio(b: Candle[], q: number, W: number): Num[] {
  const out: Num[] = []
  const d = b.map((x, i) => (i ? x.close - b[i - 1].close : 0))
  const m2 = b.map((x, i) => (i >= q ? (x.close - b[i - q].close) ** 2 : 0))
  let s1 = 0, sq = 0                                    // sommes glissantes sur les W dernières bougies
  for (let i = 0; i < b.length; i++) {
    s1 += d[i] * d[i]; sq += m2[i]
    if (i >= W) { s1 -= d[i - W] * d[i - W]; sq -= m2[i - W] }
    out.push(i >= W + q && s1 > 0 ? sq / (q * s1) : null)
  }
  return out
}

export function regime(b: Candle[], p: Record<string, number>, c: string[]): IndicatorOutput {
  const q = Math.max(2, Math.round(p.q)), W = Math.max(q * 4, Math.round(p.w))
  const vr = varianceRatio(b, q, W)
  // bruit du hasard : écart-type du ratio pour une marche aléatoire (Lo-MacKinlay, variations qui se chevauchent)
  const se = Math.sqrt((2 * (2 * q - 1) * (q - 1)) / (3 * q * W))
  // le régime tient-il ? corrélation entre le ratio d'un bloc et celui du bloc SUIVANT (blocs disjoints de W bougies)
  const xs: number[] = [], ys: number[] = []
  for (let i = W + q; i + W < b.length; i += W) { const a = vr[i], z = vr[i + W]; if (a != null && z != null) { xs.push(a); ys.push(z) } }
  let corr = NaN
  if (xs.length >= 5) {
    const mx = xs.reduce((s, x) => s + x, 0) / xs.length, my = ys.reduce((s, x) => s + x, 0) / ys.length
    let sxy = 0, sxx = 0, syy = 0
    xs.forEach((x, k) => { sxy += (x - mx) * (ys[k] - my); sxx += (x - mx) ** 2; syy += (ys[k] - my) ** 2 })
    corr = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN
  }
  const now = [...vr].reverse().find((x) => x != null)
  const read = now == null ? '' : now > 1 + 2 * se ? 'tendance' : now < 1 - 2 * se ? 'oscillation (retour à la moyenne)' : 'hasard (dans le bruit)'
  const name = `Ratio de variance (${q} b. / ${W} b.)` + (now != null ? ` · maintenant ${fr(now, 2)} = ${read}` : '')
    + (Number.isFinite(corr) ? ` · le régime se prolonge-t-il ? corrélation avec le bloc suivant ${fr(corr, 2)} sur ${xs.length} blocs `
      + `(hasard ≈ 0 ± ${fr(2 / Math.sqrt(xs.length), 2)})` : '')
  const colored = lineOf(name, c[0], b, vr, { width: 2 })
  colored.data = colored.data.map((x) => ({ ...x, color: x.value > 1 + 2 * se ? c[1] : x.value < 1 - 2 * se ? c[2] : c[0] }))
  return { lines: [colored], levels: [1 - 2 * se, 1, 1 + 2 * se], precision: 2 }
}
