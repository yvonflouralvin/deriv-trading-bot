// IA « direction du marché » : petit réseau de neurones entraîné dans le navigateur sur l'historique affiché.
//
// Pour chaque bougie CLÔTURÉE i, le modèle donne la probabilité que la clôture, h bougies plus tard, soit plus haute
// que la clôture de i. Entrées : les N dernières bougies (rendement, corps, mèches, amplitude, en ATR) et un peu de
// contexte (rendements 5 / 10 / 20 / 50 bougies, écart aux moyennes 20 / 50, RSI, heure).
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
  model: number      // 0 = logistique, 1 = 1 couche, 2 = 2 couches, 3 = 3 couches
  train: number      // exemples minimum avant la première prédiction
  retrain: number    // réapprendre toutes les N bougies
  ens: number        // nombre de réseaux moyennés
  mem: number        // exemples d'apprentissage max (les plus récents ; 0 = tous)
  hist: number       // bougies d'historique chargées pour apprendre, en plus de celles affichées (0 = affichées seulement)
  epochs: number     // passes d'apprentissage
  seuil: number      // seuil « confiant » en % (ex. 60 → > 60 % ou < 40 %)
  balance: number    // 1 = hausses et baisses pèsent autant à l'apprentissage (neutralise la tendance de fond)
  l2?: number        // régularisation (interne)
}

export const AI_DEFAULTS: AiParams = { h: 6, n: 10, model: 1, train: 300, retrain: 100, ens: 3, mem: 20000, hist: 20000, epochs: 10, seuil: 60, balance: 1 }

export interface AiStats {
  known: number          // prédictions dont le résultat est connu
  hits: number           // bonnes directions (proba > 50 % et hausse, ou < 50 % et baisse)
  confKnown: number      // idem, seulement quand la proba dépasse le seuil
  confHits: number
  upRate: number         // part des hausses dans ces mêmes cas (référence « toujours hausse »)
  upHits: number         // hausses réelles annoncées comme hausses (sur upRate × known)
  dnHits: number         // baisses réelles annoncées comme baisses
}

export interface AiResult { prob: (number | null)[]; stats: AiStats; models: number }

const LAYERS: number[][] = [[], [16], [32, 16], [64, 32, 16]]
// régularisation par profondeur, réglée sur marchés synthétiques (tendance, retour à la moyenne, marche aléatoire)
const L2 = [0.1, 0.1, 0.03, 0.03]

// ---- caractéristiques ----------------------------------------------------------------------------
function atr(b: AiBar[], n = 14): (number | null)[] {
  const out: (number | null)[] = new Array(b.length).fill(null)
  let a: number | null = null
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].high - b[i].low, Math.abs(b[i].high - b[i - 1].close), Math.abs(b[i].low - b[i - 1].close))
    a = a == null ? tr : (a * (n - 1) + tr) / n
    if (i >= n) out[i] = a
  }
  return out
}

function rsi(c: number[], n = 14): (number | null)[] {
  const out: (number | null)[] = new Array(c.length).fill(null)
  let g = 0, l = 0
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0)
    if (i <= n) { g += up / n; l += dn / n } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n }
    if (i >= n) out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l)
  }
  return out
}

/** Vecteur d'entrée de la bougie i (null si l'historique est trop court). Utilise seulement bars[0..i]. */
export function features(b: AiBar[], i: number, N: number, A: (number | null)[], R: (number | null)[], cs: number[]): number[] | null {
  const a = A[i], r = R[i]
  if (i < Math.max(N, 50) || a == null || !(a > 0) || r == null) return null
  const c = b[i].close, f: number[] = []
  for (let k = i - N + 1; k <= i; k++) {
    const x = b[k], p = b[k - 1].close
    f.push((x.close - p) / a, (x.close - x.open) / a, (x.high - Math.max(x.open, x.close)) / a,
           (Math.min(x.open, x.close) - x.low) / a, (x.high - x.low) / a, (x.close - c) / a)
  }
  const ma = (n: number) => (cs[i + 1] - cs[i + 1 - n]) / n
  const m20 = ma(20), m50 = ma(50)
  const hr = new Date(b[i].time * 1000).getUTCHours()
  f.push((c - b[i - 5].close) / a, (c - b[i - 10].close) / a, (c - b[i - 20].close) / a, (c - b[i - 50].close) / a,
         (c - m20) / a, (c - m50) / a, (m20 - m50) / a, r / 100 - 0.5,
         Math.sin((2 * Math.PI * hr) / 24), Math.cos((2 * Math.PI * hr) / 24))
  return f
}

// ---- réseau de neurones (perceptron multicouche, ReLU, sortie sigmoïde) ----------------------------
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

interface Net { W: Float64Array[]; B: Float64Array[]; sizes: number[]; mu: Float64Array; sd: Float64Array }

function forward(net: Net, x: Float64Array, acts?: Float64Array[]): number {
  let h = x
  const L = net.W.length
  for (let l = 0; l < L; l++) {
    const nin = net.sizes[l], nout = net.sizes[l + 1], W = net.W[l], B = net.B[l]
    const o = new Float64Array(nout)
    for (let j = 0; j < nout; j++) {
      let s = B[j]
      const off = j * nin
      for (let k = 0; k < nin; k++) s += W[off + k] * h[k]
      o[j] = l < L - 1 ? (s > 0 ? s : 0) : s
    }
    if (acts) acts[l + 1] = o
    h = o
  }
  return h[0]
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))

function standardize(net: Net, f: number[]): Float64Array {
  const x = new Float64Array(f.length)
  for (let k = 0; k < f.length; k++) x[k] = Math.max(-5, Math.min(5, (f[k] - net.mu[k]) / net.sd[k]))
  return x
}

/** Apprentissage : Adam, mini-lots de 32, pénalité L2 ; graine fixe → résultat reproductible.
 *  `init` : poursuivre l'apprentissage d'un réseau existant (réapprentissage rapide, mêmes normalisations). */
export function trainNet(X: number[][], y: number[], hidden: number[], epochs: number, seed: number, init?: Net, l2 = 1e-2, balance = false): Net {
  const d = X[0].length, rand = rng(seed)
  // pondération : avec `balance`, hausses et baisses comptent autant (le réseau n'apprend pas la tendance de fond)
  const pUp = Math.min(0.95, Math.max(0.05, y.reduce((a, v) => a + v, 0) / y.length))
  const wt = balance ? [0.5 / (1 - pUp), 0.5 / pUp] : [1, 1]
  let net: Net
  if (init) {
    net = { W: init.W.map((w) => w.slice()), B: init.B.map((w) => w.slice()), sizes: init.sizes, mu: init.mu, sd: init.sd }
  } else {
    const mu = new Float64Array(d), sd = new Float64Array(d)
    for (const f of X) for (let k = 0; k < d; k++) mu[k] += f[k] / X.length
    for (const f of X) for (let k = 0; k < d; k++) sd[k] += (f[k] - mu[k]) ** 2 / X.length
    for (let k = 0; k < d; k++) sd[k] = Math.sqrt(sd[k]) || 1
    const sizes = [d, ...hidden, 1]
    net = { W: [], B: [], sizes, mu, sd }
    for (let l = 0; l < sizes.length - 1; l++) {
      const w = new Float64Array(sizes[l] * sizes[l + 1]), sc = Math.sqrt(6 / sizes[l])
      for (let k = 0; k < w.length; k++) w[k] = (rand() * 2 - 1) * sc * (l === sizes.length - 2 ? 0.1 : 1)
      net.W.push(w); net.B.push(new Float64Array(sizes[l + 1]))
    }
  }
  const sizes = net.sizes, L = net.W.length
  // régularisation allégée quand les exemples sont nombreux (réglée sur 1 500 exemples ; mesuré sur M5 / M15 réels :
  // 20 000 exemples avec régularisation fixe → réseau constant à 50 % ; allégée → meilleur que sur 1 500 exemples)
  l2 *= Math.min(1, 1500 / X.length)
  const Xs = X.map((f) => standardize(net, f))
  const P = [...net.W, ...net.B], M = P.map((p) => new Float64Array(p.length)), V = P.map((p) => new Float64Array(p.length))
  const G = P.map((p) => new Float64Array(p.length))
  // tampons réutilisés (aucune allocation dans la boucle)
  const acts = sizes.map((n) => new Float64Array(n)), dl = sizes.map((n) => new Float64Array(n))
  const lr = 0.003, b1 = 0.9, b2 = 0.999
  const idx = Array.from({ length: X.length }, (_, k) => k)
  let step = 0
  for (let ep = 0; ep < epochs; ep++) {
    for (let k = idx.length - 1; k > 0; k--) { const j = Math.floor(rand() * (k + 1)); const t = idx[k]; idx[k] = idx[j]; idx[j] = t }
    for (let s0 = 0; s0 < idx.length; s0 += 32) {
      for (const g of G) g.fill(0)
      const s1 = Math.min(idx.length, s0 + 32)
      for (let q = s0; q < s1; q++) {
        const n = idx[q], x0 = Xs[n]
        // propagation avant
        acts[0].set(x0)
        for (let l = 0; l < L; l++) {
          const nin = sizes[l], nout = sizes[l + 1], W = net.W[l], B = net.B[l], h = acts[l], o = acts[l + 1]
          for (let j = 0; j < nout; j++) {
            let s = B[j]
            const off = j * nin
            for (let k = 0; k < nin; k++) s += W[off + k] * h[k]
            o[j] = l < L - 1 ? (s > 0 ? s : 0) : s
          }
        }
        // rétropropagation
        dl[L][0] = (sigmoid(acts[L][0]) - y[n]) * wt[y[n]]
        for (let l = L - 1; l >= 0; l--) {
          const nin = sizes[l], nout = sizes[l + 1], W = net.W[l], gW = G[l], gB = G[L + l], a = acts[l], dOut = dl[l + 1], dIn = dl[l]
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
      }
      step++
      const c1 = 1 - b1 ** step, c2 = 1 - b2 ** step, nb = s1 - s0
      for (let p = 0; p < P.length; p++) {
        const w = P[p], g = G[p], m = M[p], v = V[p], isW = p < L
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

export function predict(net: Net, f: number[]): number {
  return sigmoid(forward(net, standardize(net, f)))
}

// ---- walk-forward ---------------------------------------------------------------------------------
/** Cache des modèles appris (clé = réglages + série + point de réapprentissage) : une nouvelle bougie ne réapprend
 *  au plus qu'un modèle au lieu de tout l'historique. */
const netCache = new Map<string, Net[]>()

/** `from` : première bougie où une prédiction est demandée (les précédentes ne servent qu'à apprendre). */
export function walkForward(b: AiBar[], q: Partial<AiParams>, from = 0): AiResult {
  const p: AiParams = { ...AI_DEFAULTS, ...q }
  const h = Math.max(1, Math.round(p.h)), N = Math.max(2, Math.round(p.n)), R = Math.max(1, Math.round(p.retrain))
  const hidden = LAYERS[Math.max(0, Math.min(3, Math.round(p.model)))]
  const A = atr(b), Rs = rsi(b.map((x) => x.close)), cs = [0]
  for (const x of b) cs.push(cs[cs.length - 1] + x.close)
  const F = b.map((_, i) => features(b, i, N, A, Rs, cs))
  const prob: (number | null)[] = new Array(b.length).fill(null)
  const stats: AiStats = { known: 0, hits: 0, confKnown: 0, confHits: 0, upRate: 0, upHits: 0, dnHits: 0 }
  const label = (j: number) => (b[j + h].close > b[j].close ? 1 : 0)
  const valid = (j: number) => F[j] != null && b[j + h].close !== b[j].close
  const pk = JSON.stringify([h, N, hidden, p.mem, p.epochs, p.ens, p.l2, p.balance, b[0]?.time, b[0]?.close])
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
          trainNet(X.slice(lo), y.slice(lo), hidden, prevNets ? Math.max(2, Math.round(E / 5)) : E, 1 + s * 7919 + k, prevNets?.[s], p.l2 ?? L2[hidden.length], p.balance >= 1))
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
