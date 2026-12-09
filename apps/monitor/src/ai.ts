// IA « direction du marché » : petit réseau de neurones entraîné dans le navigateur sur l'historique affiché.
//
// Pour chaque bougie CLÔTURÉE i, le modèle donne la probabilité que la clôture, h bougies plus tard, soit plus haute
// que la clôture de i. Entrées : les N dernières bougies (rendement, corps, mèches, amplitude, en ATR) et un peu de
// contexte (rendements 5 / 10 / 20 / 50 bougies, écart aux moyennes 20 / 50, RSI, heure ; en option MACD, Bollinger,
// jour). Réseaux : logistique, denses à 1 / 2 / 3 couches, convolutif (CNN 1D) ou récurrent (LSTM), voir MODEL_NAMES.
//
// Apprentissage « walk-forward » (aucune donnée future) : le modèle utilisé à la bougie i a été appris à une bougie
// k ≤ i, uniquement sur des exemples dont le résultat était déjà connu à k (exemple j retenu si j + h ≤ k). Il est
// réappris toutes les `retrain` bougies. Calculer sur bars[:n] donne donc exactement les mêmes probabilités.
//
// La « justesse » affichée est mesurée de la même façon : prédictions faites AVANT de connaître le résultat.
// Ce fichier ne dépend de rien (il tourne dans un Web Worker et dans les tests).

export interface AiBar { time: number; open: number; high: number; low: number; close: number }

export interface AiParams {
  h: number          // horizon (bougies)
  n: number          // bougies en entrée
  model: number      // type de réseau, voir MODEL_NAMES
  train: number      // exemples minimum avant la première prédiction
  retrain: number    // réapprendre toutes les N bougies
  ens: number        // nombre de réseaux moyennés
  mem: number        // exemples d'apprentissage max (les plus récents ; 0 = tous)
  hist: number       // bougies d'historique chargées pour apprendre, en plus de celles affichées (0 = affichées seulement)
  epochs: number     // passes d'apprentissage
  seuil: number      // seuil « confiant » en % (ex. 60 → > 60 % ou < 40 %)
  balance: number    // 1 = hausses et baisses pèsent autant à l'apprentissage (neutralise la tendance de fond)
  extra: number      // 1 = entrées en plus : MACD, Bollinger, jour de la semaine
  source: number     // 0 = calcul par le moteur (serveur), 1 = dans le navigateur
  task?: number      // 1 = fourchette de prix (serveur seulement)
  mtf?: number       // 1 = entrées multi-UT (serveur seulement)
  pips?: number      // task = 2 : objectif en pips
  l2?: number        // régularisation (interne)
}

export const AI_DEFAULTS: AiParams = { h: 6, n: 10, model: 1, train: 300, retrain: 100, ens: 3, mem: 20000, hist: 20000, epochs: 10, seuil: 60, balance: 1, extra: 0, source: 0 }

/** Types de réseau proposés (valeur du paramètre « model ») */
export const MODEL_NAMES = ['Logistique', 'Dense 16', 'Dense 32-16', 'Dense 64-32-16', 'CNN 1D', 'LSTM']
// mesures (déc. 2026, vraies données, 3 paires × M5 / M15 / H1, 20 000 bougies d'apprentissage, horizon 6) : moyenne
// « hausses vues / baisses vues » et temps de calcul d'une série (Node ; un navigateur peut être 1 à 2 fois plus lent)
export const MODEL_HELP = [
  'régression logistique, sans couche cachée — 51,8 %, ~6 s',
  'réseau dense (perceptron) à 1 couche de 16 — 53,9 %, ~20 s (le meilleur de nos mesures)',
  'réseau dense à 2 couches (32 puis 16) — 53,3 %, ~40 s',
  'réseau dense à 3 couches (64, 32, 16) — 49,6 %, ~1 min 30 (se fige souvent à 50 %)',
  'réseau convolutif : 2 convolutions de 8 filtres glissant sur 3 bougies, puis 1 couche de 16 — 53,1 %, ~35 s',
  'réseau récurrent LSTM (mémoire de 8) qui lit les bougies dans l\'ordre, puis 1 couche de 16 — 53,3 %, ~2 min',
]
const DENSE: number[][] = [[], [16], [32, 16], [64, 32, 16]]
const CNN = 4, LSTM = 5, F_CNN = 8, H_LSTM = 8, HEAD = 16, SEQ = 6
// régularisation par type, réglée sur marchés synthétiques (tendance, retour à la moyenne, marche aléatoire)
const L2 = [0.1, 0.1, 0.03, 0.03, 0.03, 0.03]

export interface AiStats {
  known: number          // prédictions dont le résultat est connu
  hits: number           // bonnes directions (proba > 50 % et hausse, ou < 50 % et baisse)
  confKnown: number      // idem, seulement quand la proba dépasse le seuil
  confHits: number
  upRate: number         // part des hausses dans ces mêmes cas (référence « toujours hausse »)
  upHits: number         // hausses réelles annoncées comme hausses (sur upRate × known)
  dnHits: number         // baisses réelles annoncées comme baisses
}

export interface AiResult {
  prob: (number | null)[]
  stats: AiStats
  models: number
  status?: string        // calcul serveur pas encore prêt (ou en erreur) : message à afficher
  server?: boolean       // probabilités calculées par le moteur
  quant?: (number[] | null)[]   // fourchette : prix des quantiles 10 / 25 / 50 / 75 / 90 % dans h bougies
}

/** Statistiques de justesse de probabilités déjà calculées (prob[i] correspond à bars[i]). */
export function statsOf(b: AiBar[], prob: (number | null)[], h: number, seuil: number): AiStats {
  const st: AiStats = { known: 0, hits: 0, confKnown: 0, confHits: 0, upRate: 0, upHits: 0, dnHits: 0 }
  let ups = 0
  for (let i = 0; i < b.length && i < prob.length; i++) {
    const v = prob[i]
    if (v == null || i + h >= b.length || b[i + h].close === b[i].close) continue
    const up = b[i + h].close > b[i].close
    st.known++; ups += up ? 1 : 0
    if ((v > 0.5) === up) { st.hits++; if (up) st.upHits++; else st.dnHits++ }
    if (Math.abs(v - 0.5) * 100 >= seuil - 50) { st.confKnown++; if ((v > 0.5) === up) st.confHits++ }
  }
  st.upRate = st.known ? ups / st.known : 0
  return st
}

// ---- caractéristiques ----------------------------------------------------------------------------
type Num = number | null

function atr(b: AiBar[], n = 14): Num[] {
  const out: Num[] = new Array(b.length).fill(null)
  let a: number | null = null
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].high - b[i].low, Math.abs(b[i].high - b[i - 1].close), Math.abs(b[i].low - b[i - 1].close))
    a = a == null ? tr : (a * (n - 1) + tr) / n
    if (i >= n) out[i] = a
  }
  return out
}

function rsi(c: number[], n = 14): Num[] {
  const out: Num[] = new Array(c.length).fill(null)
  let g = 0, l = 0
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0)
    if (i <= n) { g += up / n; l += dn / n } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n }
    if (i >= n) out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l)
  }
  return out
}

function emaArr(v: number[], n: number): number[] {
  const out: number[] = [], k = 2 / (n + 1)
  let e = v[0]
  for (const x of v) { e += k * (x - e); out.push(e) }
  return out
}

/** Séries de base calculées une fois (toutes causales : la valeur en i n'utilise que bars[0..i]). */
export interface AiInd { A: Num[]; R: Num[]; cs: number[]; cs2: number[]; macd: number[]; sig: number[] }
export function indicatorsOf(b: AiBar[]): AiInd {
  const c = b.map((x) => x.close), cs = [0], cs2 = [0]
  for (const x of c) { cs.push(cs[cs.length - 1] + x); cs2.push(cs2[cs2.length - 1] + x * x) }
  const e12 = emaArr(c, 12), e26 = emaArr(c, 26), macd = c.map((_, i) => e12[i] - e26[i])
  return { A: atr(b), R: rsi(c), cs, cs2, macd, sig: emaArr(macd, 9) }
}

/** Vecteur d'entrée de la bougie i (null si l'historique est trop court). Utilise seulement bars[0..i].
 *  Les N blocs de 6 valeurs (une par bougie, de la plus ancienne à la plus récente) viennent en premier :
 *  les réseaux CNN et LSTM les lisent comme une séquence ; le contexte suit. */
export function features(b: AiBar[], i: number, N: number, I: AiInd, extra = false): number[] | null {
  const a = I.A[i], r = I.R[i]
  if (i < Math.max(N, 60) || a == null || !(a > 0) || r == null) return null
  const c = b[i].close, f: number[] = []
  for (let k = i - N + 1; k <= i; k++) {
    const x = b[k], p = b[k - 1].close
    f.push((x.close - p) / a, (x.close - x.open) / a, (x.high - Math.max(x.open, x.close)) / a,
           (Math.min(x.open, x.close) - x.low) / a, (x.high - x.low) / a, (x.close - c) / a)
  }
  const ma = (n: number) => (I.cs[i + 1] - I.cs[i + 1 - n]) / n
  const m20 = ma(20), m50 = ma(50)
  const d = new Date(b[i].time * 1000), hr = d.getUTCHours() + d.getUTCMinutes() / 60
  f.push((c - b[i - 5].close) / a, (c - b[i - 10].close) / a, (c - b[i - 20].close) / a, (c - b[i - 50].close) / a,
         (c - m20) / a, (c - m50) / a, (m20 - m50) / a, r / 100 - 0.5,
         Math.sin((2 * Math.PI * hr) / 24), Math.cos((2 * Math.PI * hr) / 24))
  if (extra) {
    // MACD (12, 26, 9) et Bollinger (20, 2) en ATR, jour de la semaine
    const sd = Math.sqrt(Math.max(0, (I.cs2[i + 1] - I.cs2[i - 19]) / 20 - m20 * m20)), wd = d.getUTCDay()
    f.push(I.macd[i] / a, (I.macd[i] - I.sig[i]) / a, sd > 0 ? (c - m20) / (4 * sd) : 0, (4 * sd) / a,
           Math.sin((2 * Math.PI * wd) / 7), Math.cos((2 * Math.PI * wd) / 7))
  }
  return f
}

// ---- réseaux de neurones -------------------------------------------------------------------------
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))

/** Un réseau : ses paramètres (P, isW = poids pénalisés par L2, les biais ne le sont pas) et la normalisation. */
export interface Net { kind: number; N: number; d: number; P: Float64Array[]; isW: boolean[]; mu: Float64Array; sd: Float64Array }
interface Scratch { a: Float64Array[]; g: Float64Array[] }

function newNet(kind: number, N: number, d: number, rand: () => number): Net {
  const U = (n: number, fanIn: number, small = false) => {
    const w = new Float64Array(n), sc = Math.sqrt(6 / fanIn) * (small ? 0.1 : 1)
    for (let k = 0; k < n; k++) w[k] = (rand() * 2 - 1) * sc
    return w
  }
  const Z = (n: number) => new Float64Array(n)
  const ctx = d - SEQ * N
  let P: Float64Array[], nW: number
  if (kind === CNN) {
    const Uh = F_CNN + ctx
    P = [U(F_CNN * SEQ * 3, SEQ * 3), U(F_CNN * F_CNN * 3, F_CNN * 3), U(HEAD * Uh, Uh), U(HEAD, HEAD, true), Z(F_CNN), Z(F_CNN), Z(HEAD), Z(1)]
    nW = 4
  } else if (kind === LSTM) {
    const Uh = H_LSTM + ctx, bg = Z(4 * H_LSTM)
    for (let k = H_LSTM; k < 2 * H_LSTM; k++) bg[k] = 1          // porte d'oubli ouverte au départ
    P = [U(4 * H_LSTM * SEQ, (SEQ + H_LSTM) * 3), U(4 * H_LSTM * H_LSTM, (SEQ + H_LSTM) * 3), U(HEAD * Uh, Uh), U(HEAD, HEAD, true), bg, Z(HEAD), Z(1)]
    nW = 4
  } else {
    const sizes = [d, ...DENSE[kind], 1], W: Float64Array[] = [], B: Float64Array[] = []
    for (let l = 0; l < sizes.length - 1; l++) {
      W.push(U(sizes[l] * sizes[l + 1], sizes[l], l === sizes.length - 2)); B.push(Z(sizes[l + 1]))
    }
    P = [...W, ...B]; nW = W.length
  }
  return { kind, N, d, P, isW: P.map((_, k) => k < nW), mu: Z(d), sd: Z(d).fill(1) }
}

function scratchOf(m: Net): Scratch {
  const F = (n: number) => new Float64Array(n), ctx = m.d - SEQ * m.N
  if (m.kind === CNN) {
    const T1 = m.N - 2, T2 = m.N - 4, Uh = F_CNN + ctx
    return { a: [F(T1 * F_CNN), F(T2 * F_CNN), F(Uh), F(HEAD)], g: [F(T1 * F_CNN), F(T2 * F_CNN), F(Uh), F(HEAD)] }
  }
  if (m.kind === LSTM) {
    const H = H_LSTM, Uh = H + ctx
    return { a: [F(m.N * 4 * H), F((m.N + 1) * H), F((m.N + 1) * H), F(Uh), F(HEAD)], g: [F(4 * H), F(H), F(H), F(Uh), F(HEAD), F(H)] }
  }
  const sizes = [m.d, ...DENSE[m.kind], 1]
  return { a: sizes.map((n) => F(n)), g: sizes.map((n) => F(n)) }
}

/** Tête commune CNN / LSTM : u → 16 (ReLU) → 1. Renvoie le logit. */
function headFwd(Wh: Float64Array, bh: Float64Array, Wo: Float64Array, bo: Float64Array, u: Float64Array, hh: Float64Array): number {
  const Uh = u.length
  let z = bo[0]
  for (let j = 0; j < HEAD; j++) {
    let t = bh[j]
    for (let k = 0; k < Uh; k++) t += Wh[j * Uh + k] * u[k]
    hh[j] = t > 0 ? t : 0
    z += Wo[j] * hh[j]
  }
  return z
}
function headBwd(dz: number, Wh: Float64Array, Wo: Float64Array, u: Float64Array, hh: Float64Array, gWh: Float64Array, gbh: Float64Array,
                 gWo: Float64Array, gbo: Float64Array, du: Float64Array, nNeed: number) {
  const Uh = u.length
  gbo[0] += dz
  du.fill(0, 0, nNeed)
  for (let j = 0; j < HEAD; j++) {
    gWo[j] += dz * hh[j]
    if (hh[j] <= 0) continue
    const dj = dz * Wo[j]
    gbh[j] += dj
    for (let k = 0; k < Uh; k++) gWh[j * Uh + k] += dj * u[k]
    for (let k = 0; k < nNeed; k++) du[k] += dj * Wh[j * Uh + k]
  }
}

/** Propagation avant (logit) ; si G est fourni, rétropropagation de dlogit = (p − y) · w, cumulée dans G. */
function run(m: Net, x: Float64Array, s: Scratch, G?: Float64Array[], y = 0, w = 1): number {
  const P = m.P, N = m.N, ctxOff = SEQ * N, ctx = m.d - ctxOff
  if (m.kind === CNN) {
    const [C1, C2, Wh, Wo, c1b, c2b, bh, bo] = P, [a1, a2, u, hh] = s.a, T1 = N - 2, T2 = N - 4, Fn = F_CNN
    for (let t = 0; t < T1; t++) for (let f = 0; f < Fn; f++) {
      let z = c1b[f]
      for (let c = 0; c < SEQ; c++) for (let k = 0; k < 3; k++) z += C1[(f * SEQ + c) * 3 + k] * x[(t + k) * SEQ + c]
      a1[t * Fn + f] = z > 0 ? z : 0
    }
    for (let t = 0; t < T2; t++) for (let f = 0; f < Fn; f++) {
      let z = c2b[f]
      for (let g = 0; g < Fn; g++) for (let k = 0; k < 3; k++) z += C2[(f * Fn + g) * 3 + k] * a1[(t + k) * Fn + g]
      a2[t * Fn + f] = z > 0 ? z : 0
    }
    for (let f = 0; f < Fn; f++) { let v = 0; for (let t = 0; t < T2; t++) v += a2[t * Fn + f]; u[f] = v / T2 }
    for (let k = 0; k < ctx; k++) u[Fn + k] = x[ctxOff + k]
    const z = headFwd(Wh, bh, Wo, bo, u, hh)
    if (!G) return z
    const dz = (sigmoid(z) - y) * w, [da1, da2, du] = s.g
    headBwd(dz, Wh, Wo, u, hh, G[2], G[6], G[3], G[7], du, Fn)
    for (let t = 0; t < T2; t++) for (let f = 0; f < Fn; f++) da2[t * Fn + f] = a2[t * Fn + f] > 0 ? du[f] / T2 : 0
    da1.fill(0)
    const gC2 = G[1], gc2b = G[5]
    for (let t = 0; t < T2; t++) for (let f = 0; f < Fn; f++) {
      const dv = da2[t * Fn + f]
      if (dv === 0) continue
      gc2b[f] += dv
      for (let g = 0; g < Fn; g++) for (let k = 0; k < 3; k++) {
        gC2[(f * Fn + g) * 3 + k] += dv * a1[(t + k) * Fn + g]
        da1[(t + k) * Fn + g] += dv * C2[(f * Fn + g) * 3 + k]
      }
    }
    const gC1 = G[0], gc1b = G[4]
    for (let t = 0; t < T1; t++) for (let f = 0; f < Fn; f++) {
      if (a1[t * Fn + f] <= 0) continue
      const dv = da1[t * Fn + f]
      gc1b[f] += dv
      for (let c = 0; c < SEQ; c++) for (let k = 0; k < 3; k++) gC1[(f * SEQ + c) * 3 + k] += dv * x[(t + k) * SEQ + c]
    }
    return z
  }
  if (m.kind === LSTM) {
    const [Wx, Wr, Wh, Wo, bg, bh, bo] = P, [gt, cc, hs, u, hh] = s.a, H = H_LSTM, H4 = 4 * H
    // états : cc / hs indexés t + 1 (t = −1 → 0)
    cc.fill(0, 0, H); hs.fill(0, 0, H)
    for (let t = 0; t < N; t++) {
      const go = t * H4, xo = t * SEQ, ho = t * H, no = (t + 1) * H
      for (let r = 0; r < H4; r++) {
        let z = bg[r]
        for (let c = 0; c < SEQ; c++) z += Wx[r * SEQ + c] * x[xo + c]
        for (let k = 0; k < H; k++) z += Wr[r * H + k] * hs[ho + k]
        gt[go + r] = r >= 2 * H && r < 3 * H ? Math.tanh(z) : sigmoid(z)
      }
      for (let k = 0; k < H; k++) {
        const c = gt[go + H + k] * cc[ho + k] + gt[go + k] * gt[go + 2 * H + k]
        cc[no + k] = c; hs[no + k] = gt[go + 3 * H + k] * Math.tanh(c)
      }
    }
    for (let k = 0; k < H; k++) u[k] = hs[N * H + k]
    for (let k = 0; k < ctx; k++) u[H + k] = x[ctxOff + k]
    const z = headFwd(Wh, bh, Wo, bo, u, hh)
    if (!G) return z
    const dz0 = (sigmoid(z) - y) * w, [dzv, dh, dc, du, , tmp] = s.g
    headBwd(dz0, Wh, Wo, u, hh, G[2], G[5], G[3], G[6], du, H)
    for (let k = 0; k < H; k++) { dh[k] = du[k]; dc[k] = 0 }
    const gWx = G[0], gWr = G[1], gbg = G[4]
    for (let t = N - 1; t >= 0; t--) {
      const go = t * H4, xo = t * SEQ, ho = t * H, no = (t + 1) * H
      for (let k = 0; k < H; k++) {
        const i = gt[go + k], f = gt[go + H + k], g = gt[go + 2 * H + k], o = gt[go + 3 * H + k], tc = Math.tanh(cc[no + k])
        const dck = dc[k] + dh[k] * o * (1 - tc * tc)
        dzv[k] = dck * g * i * (1 - i)                       // porte d'entrée
        dzv[H + k] = dck * cc[ho + k] * f * (1 - f)          // porte d'oubli
        dzv[2 * H + k] = dck * i * (1 - g * g)               // candidat
        dzv[3 * H + k] = dh[k] * tc * o * (1 - o)            // porte de sortie
        dc[k] = dck * f
      }
      tmp.fill(0)
      for (let r = 0; r < H4; r++) {
        const dv = dzv[r]
        gbg[r] += dv
        for (let c = 0; c < SEQ; c++) gWx[r * SEQ + c] += dv * x[xo + c]
        for (let k = 0; k < H; k++) { gWr[r * H + k] += dv * hs[ho + k]; tmp[k] += dv * Wr[r * H + k] }
      }
      for (let k = 0; k < H; k++) dh[k] = tmp[k]
    }
    return z
  }
  // réseau dense
  const L = P.length / 2, acts = s.a, dl = s.g, sizes = acts.map((v) => v.length)
  acts[0].set(x)
  for (let l = 0; l < L; l++) {
    const nin = sizes[l], nout = sizes[l + 1], W = P[l], B = P[L + l], h = acts[l], o = acts[l + 1]
    for (let j = 0; j < nout; j++) {
      let v = B[j]
      const off = j * nin
      for (let k = 0; k < nin; k++) v += W[off + k] * h[k]
      o[j] = l < L - 1 ? (v > 0 ? v : 0) : v
    }
  }
  const z = acts[L][0]
  if (!G) return z
  dl[L][0] = (sigmoid(z) - y) * w
  for (let l = L - 1; l >= 0; l--) {
    const nin = sizes[l], nout = sizes[l + 1], W = P[l], gW = G[l], gB = G[L + l], a = acts[l], dOut = dl[l + 1], dIn = dl[l]
    if (l > 0) dIn.fill(0)
    for (let j = 0; j < nout; j++) {
      const dj = dOut[j]
      if (dj === 0) continue
      gB[j] += dj
      const off = j * nin
      if (l > 0) for (let k = 0; k < nin; k++) { gW[off + k] += dj * a[k]; dIn[k] += dj * W[off + k] }
      else for (let k = 0; k < nin; k++) gW[off + k] += dj * a[k]
    }
    if (l > 0) for (let k = 0; k < nin; k++) if (a[k] <= 0) dIn[k] = 0
  }
  return z
}

function standardize(net: Net, f: number[]): Float64Array {
  const x = new Float64Array(f.length)
  for (let k = 0; k < f.length; k++) x[k] = Math.max(-5, Math.min(5, (f[k] - net.mu[k]) / net.sd[k]))
  return x
}

/** Gradient exact d'un exemple (tests). */
export function gradOf(m: Net, f: number[], y: number): { loss: number; G: Float64Array[] } {
  const x = standardize(m, f), G = m.P.map((p) => new Float64Array(p.length)), s = scratchOf(m)
  const z = run(m, x, s, G, y, 1), p = sigmoid(z)
  return { loss: -(y * Math.log(p) + (1 - y) * Math.log(1 - p)), G }
}
export function lossOf(m: Net, f: number[], y: number): number {
  const p = sigmoid(run(m, standardize(m, f), scratchOf(m)))
  return -(y * Math.log(p) + (1 - y) * Math.log(1 - p))
}
export function initNet(kind: number, N: number, X: number[][], seed: number): Net {
  const m = newNet(kind, N, X[0].length, rng(seed)), d = X[0].length
  m.sd.fill(0)
  for (const f of X) for (let k = 0; k < d; k++) m.mu[k] += f[k] / X.length
  for (const f of X) for (let k = 0; k < d; k++) m.sd[k] += (f[k] - m.mu[k]) ** 2 / X.length
  for (let k = 0; k < d; k++) m.sd[k] = Math.sqrt(m.sd[k]) || 1
  return m
}

/** Apprentissage : Adam, mini-lots de 32, pénalité L2 ; graine fixe → résultat reproductible.
 *  `init` : poursuivre l'apprentissage d'un réseau existant (réapprentissage rapide, mêmes normalisations). */
export function trainNet(X: number[][], y: number[], kind: number, N: number, epochs: number, seed: number, init?: Net, l2 = 1e-2, balance = false): Net {
  const rand = rng(seed)
  const pUp = Math.min(0.95, Math.max(0.05, y.reduce((a, v) => a + v, 0) / y.length))
  // pondération : avec `balance`, hausses et baisses comptent autant (le réseau n'apprend pas la tendance de fond)
  const wt = balance ? [0.5 / (1 - pUp), 0.5 / pUp] : [1, 1]
  const net: Net = init ? { ...init, P: init.P.map((w) => w.slice()) } : initNet(kind, N, X, seed)
  // régularisation allégée quand les exemples sont nombreux (réglée sur 1 500 exemples ; mesuré sur M5 / M15 réels :
  // 20 000 exemples avec régularisation fixe → réseau constant à 50 % ; allégée → meilleur que sur 1 500 exemples)
  l2 *= Math.min(1, 1500 / X.length)
  const Xs = X.map((f) => standardize(net, f)), s = scratchOf(net)
  const P = net.P, M = P.map((p) => new Float64Array(p.length)), V = P.map((p) => new Float64Array(p.length))
  const G = P.map((p) => new Float64Array(p.length))
  const lr = 0.003, b1 = 0.9, b2 = 0.999
  const idx = Array.from({ length: X.length }, (_, k) => k)
  let step = 0
  for (let ep = 0; ep < epochs; ep++) {
    for (let k = idx.length - 1; k > 0; k--) { const j = Math.floor(rand() * (k + 1)); const t = idx[k]; idx[k] = idx[j]; idx[j] = t }
    for (let s0 = 0; s0 < idx.length; s0 += 32) {
      for (const g of G) g.fill(0)
      const s1 = Math.min(idx.length, s0 + 32)
      for (let q = s0; q < s1; q++) { const n = idx[q]; run(net, Xs[n], s, G, y[n], wt[y[n]]) }
      step++
      const c1 = 1 - b1 ** step, c2 = 1 - b2 ** step, nb = s1 - s0
      for (let p = 0; p < P.length; p++) {
        const w = P[p], g = G[p], m = M[p], v = V[p], isW = net.isW[p]
        for (let k = 0; k < w.length; k++) {
          const gk = g[k] / nb + (isW ? l2 * w[k] : 0)
          m[k] = b1 * m[k] + (1 - b1) * gk
          v[k] = b2 * v[k] + (1 - b2) * gk * gk
          w[k] -= (lr * (m[k] / c1)) / (Math.sqrt(v[k] / c2) + 1e-8)
        }
      }
    }
  }
  return net
}

const predScratch = new WeakMap<Net, Scratch>()
export function predict(net: Net, f: number[]): number {
  let s = predScratch.get(net)
  if (!s) { s = scratchOf(net); predScratch.set(net, s) }
  return sigmoid(run(net, standardize(net, f), s))
}

// ---- walk-forward ---------------------------------------------------------------------------------
/** Cache des modèles appris (clé = réglages + série + point de réapprentissage) : une nouvelle bougie ne réapprend
 *  au plus qu'un modèle au lieu de tout l'historique. */
const netCache = new Map<string, Net[]>()

/** `from` : première bougie où une prédiction est demandée (les précédentes ne servent qu'à apprendre). */
export function walkForward(b: AiBar[], q: Partial<AiParams>, from = 0): AiResult {
  const p: AiParams = { ...AI_DEFAULTS, ...q }
  const h = Math.max(1, Math.round(p.h)), N = Math.max(2, Math.round(p.n)), R = Math.max(1, Math.round(p.retrain))
  const kind = Math.max(0, Math.min(MODEL_NAMES.length - 1, Math.round(p.model)))
  const Nn = kind === CNN ? Math.max(5, N) : N                  // le CNN a besoin d'au moins 5 bougies (2 fenêtres de 3)
  const I = indicatorsOf(b), extra = p.extra >= 1
  const F = b.map((_, i) => features(b, i, Nn, I, extra))
  const prob: (number | null)[] = new Array(b.length).fill(null)
  const stats: AiStats = { known: 0, hits: 0, confKnown: 0, confHits: 0, upRate: 0, upHits: 0, dnHits: 0 }
  const label = (j: number) => (b[j + h].close > b[j].close ? 1 : 0)
  const valid = (j: number) => F[j] != null && b[j + h].close !== b[j].close
  const pk = JSON.stringify([h, Nn, kind, extra, p.mem, p.epochs, p.ens, p.l2, p.balance, b[0]?.time, b[0]?.close])
  // premier point de réapprentissage : dès que `train` exemples ont un résultat connu
  let first = -1, cnt = 0
  for (let k = 0; k < b.length; k++) {
    if (k - h >= 0 && valid(k - h)) cnt++
    if (cnt >= p.train && k >= from) { first = k; break }
  }
  let models = 0, ups = 0
  let prevNets: Net[] | undefined
  if (first >= 0) {
    for (let k = first; k < b.length; k += R) {
      const key = `${pk}|${k}|${b[k].time}|${b[k].close}`
      let nets = netCache.get(key)
      if (!nets) {
        const X: number[][] = [], y: number[] = []
        for (let j = 0; j + h <= k; j++) if (valid(j)) { X.push(F[j]!); y.push(label(j)) }
        const lo = p.mem > 0 ? Math.max(0, X.length - p.mem) : 0
        const E = Math.max(1, Math.round(p.epochs))
        // premier modèle : apprentissage complet ; ensuite on PART du modèle précédent (appris avant k, donc causal)
        // et on fait quelques passes sur les exemples à jour : bien plus rapide que de tout recommencer
        nets = Array.from({ length: Math.max(1, Math.round(p.ens)) }, (_, s) =>
          trainNet(X.slice(lo), y.slice(lo), kind, Nn, prevNets ? Math.max(2, Math.round(E / 5)) : E, 1 + s * 7919 + k, prevNets?.[s], p.l2 ?? L2[kind], p.balance >= 1))
        if (netCache.size > 400) netCache.clear()
        netCache.set(key, nets)
      }
      prevNets = nets
      models++
      for (let i = k; i < Math.min(k + R, b.length); i++) {
        const f = F[i]
        if (!f) continue
        const v = nets.reduce((s, n) => s + predict(n, f), 0) / nets.length
        prob[i] = v
        if (i + h < b.length && b[i + h].close !== b[i].close) {
          const up = b[i + h].close > b[i].close
          stats.known++; ups += up ? 1 : 0
          if ((v > 0.5) === up) { stats.hits++; if (up) stats.upHits++; else stats.dnHits++ }
          if (Math.abs(v - 0.5) * 100 >= p.seuil - 50) { stats.confKnown++; if ((v > 0.5) === up) stats.confHits++ }
        }
      }
    }
  }
  stats.upRate = stats.known ? ups / stats.known : 0
  return { prob, stats, models }
}
