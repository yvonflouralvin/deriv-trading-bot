"""
IA « direction du marché » côté serveur : mêmes entrées et mêmes réseaux que l'outil du Monitor
(apps/monitor/src/ai.ts), en numpy.

Pour chaque bougie CLÔTURÉE i : probabilité que la clôture, h bougies plus tard, soit plus haute que celle de i.
Apprentissage « walk-forward » (aucune donnée future) : le réseau utilisé à la bougie i a été appris à une bougie
k ≤ i, uniquement sur des exemples dont le résultat était connu à k (exemple j retenu si j + h ≤ k).

Réseaux (paramètre model) : 0 logistique, 1 dense 16, 2 dense 32-16, 3 dense 64-32-16, 4 CNN 1D, 5 LSTM.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from ai_params import CNN, MODEL_NAMES, normalize  # noqa: F401  (réglages communs avec l'API)

DENSE = [[], [16], [32, 16], [64, 32, 16]]
LSTM, F_CNN, H_LSTM, HEAD, SEQ = 5, 8, 8, 16, 6
L2 = [0.1, 0.1, 0.03, 0.03, 0.03, 0.03]     # réglée sur marchés synthétiques (comme ai.ts)
BATCH, LR = 32, 0.003
VERSION = 1                                  # à incrémenter si le calcul change (les prédictions sont recalculées)


# ---- caractéristiques ----------------------------------------------------------------------------- #
def _ema(v: np.ndarray, n: int) -> np.ndarray:
    out, k, e = np.empty_like(v), 2 / (n + 1), v[0]
    for i, x in enumerate(v):
        e += k * (x - e)
        out[i] = e
    return out


def features(t: np.ndarray, o: np.ndarray, h: np.ndarray, l: np.ndarray, c: np.ndarray, N: int, extra: bool):
    """Matrice des entrées (une ligne par bougie ; NaN si l'historique est trop court). Ligne i : bars[0..i] seulement.
    Mêmes valeurs que features() dans ai.ts : N blocs de 6 (de la plus ancienne à la plus récente), puis le contexte."""
    n = len(c)
    prev = np.concatenate([[c[0]], c[:-1]])
    tr = np.maximum(h - l, np.maximum(np.abs(h - prev), np.abs(l - prev)))
    atr = np.full(n, np.nan)
    a = None
    for i in range(1, n):                        # ATR de Wilder (14)
        a = tr[i] if a is None else (a * 13 + tr[i]) / 14
        if i >= 14:
            atr[i] = a
    rsi = np.full(n, np.nan)
    g = lo = 0.0
    for i in range(1, n):                        # RSI de Wilder (14)
        d = c[i] - c[i - 1]
        up, dn = max(d, 0.0), max(-d, 0.0)
        if i <= 14:
            g += up / 14; lo += dn / 14
        else:
            g = (g * 13 + up) / 14; lo = (lo * 13 + dn) / 14
        if i >= 14:
            rsi[i] = 100.0 if lo == 0 else 100 - 100 / (1 + g / lo)
    cs = np.concatenate([[0.0], np.cumsum(c)]); cs2 = np.concatenate([[0.0], np.cumsum(c * c)])
    macd = _ema(c, 12) - _ema(c, 26); sig = _ema(macd, 9)
    d = SEQ * N + 10 + (6 if extra else 0)
    X = np.full((n, d), np.nan)
    hours = ((t % 86400) / 3600.0)
    days = ((t // 86400) + 4) % 7                # 0 = dimanche, comme getUTCDay()
    for i in range(max(N, 60), n):
        A = atr[i]
        if not A > 0 or np.isnan(rsi[i]):
            continue
        k0 = i - N + 1
        cc, oo, hh, ll, pp = c[k0:i + 1], o[k0:i + 1], h[k0:i + 1], l[k0:i + 1], c[k0 - 1:i]
        seq = np.stack([(cc - pp) / A, (cc - oo) / A, (hh - np.maximum(oo, cc)) / A, (np.minimum(oo, cc) - ll) / A,
                        (hh - ll) / A, (cc - c[i]) / A], 1).ravel()
        m20 = (cs[i + 1] - cs[i - 19]) / 20; m50 = (cs[i + 1] - cs[i - 49]) / 50
        ctx = [(c[i] - c[i - 5]) / A, (c[i] - c[i - 10]) / A, (c[i] - c[i - 20]) / A, (c[i] - c[i - 50]) / A,
               (c[i] - m20) / A, (c[i] - m50) / A, (m20 - m50) / A, rsi[i] / 100 - 0.5,
               math.sin(2 * math.pi * hours[i] / 24), math.cos(2 * math.pi * hours[i] / 24)]
        if extra:
            sd = math.sqrt(max(0.0, (cs2[i + 1] - cs2[i - 19]) / 20 - m20 * m20))
            ctx += [macd[i] / A, (macd[i] - sig[i]) / A, (c[i] - m20) / (4 * sd) if sd > 0 else 0.0, 4 * sd / A,
                    math.sin(2 * math.pi * days[i] / 7), math.cos(2 * math.pi * days[i] / 7)]
        X[i, :SEQ * N] = seq
        X[i, SEQ * N:] = ctx
    return X


# ---- réseaux -------------------------------------------------------------------------------------- #
def _sig(z):
    return 1 / (1 + np.exp(-np.clip(z, -30, 30)))


@dataclass
class Net:
    kind: int
    N: int
    d: int
    P: list[np.ndarray]
    isW: list[bool]
    mu: np.ndarray
    sd: np.ndarray
    adam: list = field(default_factory=list)

    def x(self, F: np.ndarray) -> np.ndarray:
        return np.clip((F - self.mu) / self.sd, -5, 5)


def new_net(kind: int, N: int, F: np.ndarray, rng: np.random.Generator) -> Net:
    d = F.shape[1]
    U = lambda shape, fan, small=False: (rng.random(shape) * 2 - 1) * math.sqrt(6 / fan) * (0.1 if small else 1)
    ctx = d - SEQ * N
    if kind == CNN:
        Uh = F_CNN + ctx
        P = [U((F_CNN, SEQ * 3), SEQ * 3), U((F_CNN, F_CNN * 3), F_CNN * 3), U((HEAD, Uh), Uh), U((HEAD,), HEAD, True),
             np.zeros(F_CNN), np.zeros(F_CNN), np.zeros(HEAD), np.zeros(1)]
        nW = 4
    elif kind == LSTM:
        Uh = H_LSTM + ctx
        bg = np.zeros(4 * H_LSTM); bg[H_LSTM:2 * H_LSTM] = 1.0          # porte d'oubli ouverte au départ
        P = [U((4 * H_LSTM, SEQ), (SEQ + H_LSTM) * 3), U((4 * H_LSTM, H_LSTM), (SEQ + H_LSTM) * 3), U((HEAD, Uh), Uh),
             U((HEAD,), HEAD, True), bg, np.zeros(HEAD), np.zeros(1)]
        nW = 4
    else:
        sizes = [d, *DENSE[kind], 1]
        W = [U((sizes[k + 1], sizes[k]), sizes[k], k == len(sizes) - 2) for k in range(len(sizes) - 1)]
        P = W + [np.zeros(sizes[k + 1]) for k in range(len(sizes) - 1)]
        nW = len(W)
    mu = F.mean(0); sd = F.std(0); sd[sd == 0] = 1
    return Net(kind, N, d, P, [k < nW for k in range(len(P))], mu, sd)


def _head_fwd(Wh, bh, Wo, bo, u):
    hh = np.maximum(u @ Wh.T + bh, 0)
    return hh @ Wo + bo[0], hh


def _head_bwd(dz, Wh, Wo, u, hh, need):
    """renvoie gWh, gbh, gWo, gbo, du[:, :need]"""
    dh = np.outer(dz, Wo) * (hh > 0)
    return dh.T @ u, dh.sum(0), hh.T @ dz, np.array([dz.sum()]), dh @ Wh[:, :need]


def forward(m: Net, X: np.ndarray, y: np.ndarray | None = None, w: np.ndarray | None = None):
    """Logits d'un lot X (déjà normalisé) ; si y est fourni, renvoie aussi les gradients (somme sur le lot) de
    la perte logistique pondérée par w."""
    P, N, B = m.P, m.N, len(X)
    off = SEQ * N
    if m.kind == CNN:
        C1, C2, Wh, Wo, c1b, c2b, bh, bo = P
        seq = X[:, :off].reshape(B, N, SEQ)
        T1, T2 = N - 2, N - 4
        p1 = np.concatenate([seq[:, k:k + T1, :] for k in range(3)], 2)         # (B, T1, 3·6) : fenêtre, canal
        # ordre des poids : C1[f, c·3 + k] ; p1[b, t, k·6 + c] → réordonner les colonnes
        C1r = C1.reshape(F_CNN, SEQ, 3).transpose(0, 2, 1).reshape(F_CNN, 3 * SEQ)
        z1 = p1 @ C1r.T + c1b; a1 = np.maximum(z1, 0)                            # (B, T1, F)
        p2 = np.concatenate([a1[:, k:k + T2, :] for k in range(3)], 2)          # (B, T2, 3·F)
        C2r = C2.reshape(F_CNN, F_CNN, 3).transpose(0, 2, 1).reshape(F_CNN, 3 * F_CNN)
        z2 = p2 @ C2r.T + c2b; a2 = np.maximum(z2, 0)
        u = np.concatenate([a2.mean(1), X[:, off:]], 1)
        z, hh = _head_fwd(Wh, bh, Wo, bo, u)
        if y is None:
            return z
        dz = (_sig(z) - y) * w
        gWh, gbh, gWo, gbo, du = _head_bwd(dz, Wh, Wo, u, hh, F_CNN)
        da2 = np.repeat(du[:, None, :] / T2, T2, 1) * (a2 > 0)
        gC2r = np.einsum("btf,btj->fj", da2, p2); gc2b = da2.sum((0, 1))
        dp2 = da2 @ C2r                                                          # (B, T2, 3·F)
        da1 = np.zeros_like(a1)
        for k in range(3):
            da1[:, k:k + T2, :] += dp2[:, :, k * F_CNN:(k + 1) * F_CNN]
        da1 *= a1 > 0
        gC1r = np.einsum("btf,btj->fj", da1, p1); gc1b = da1.sum((0, 1))
        gC1 = gC1r.reshape(F_CNN, 3, SEQ).transpose(0, 2, 1).reshape(F_CNN, SEQ * 3)
        gC2 = gC2r.reshape(F_CNN, 3, F_CNN).transpose(0, 2, 1).reshape(F_CNN, F_CNN * 3)
        return z, [gC1, gC2, gWh, gWo, gc1b, gc2b, gbh, gbo]
    if m.kind == LSTM:
        Wx, Wr, Wh, Wo, bg, bh, bo = P
        H = H_LSTM
        seq = X[:, :off].reshape(B, N, SEQ)
        hs, cs, gs = [np.zeros((B, H))], [np.zeros((B, H))], []
        for t in range(N):
            zz = seq[:, t] @ Wx.T + hs[-1] @ Wr.T + bg
            i, f, g, o = _sig(zz[:, :H]), _sig(zz[:, H:2 * H]), np.tanh(zz[:, 2 * H:3 * H]), _sig(zz[:, 3 * H:])
            cn = f * cs[-1] + i * g
            gs.append((i, f, g, o))
            cs.append(cn); hs.append(o * np.tanh(cn))
        u = np.concatenate([hs[-1], X[:, off:]], 1)
        z, hh = _head_fwd(Wh, bh, Wo, bo, u)
        if y is None:
            return z
        dz = (_sig(z) - y) * w
        gWh, gbh, gWo, gbo, dh = _head_bwd(dz, Wh, Wo, u, hh, H)
        dc = np.zeros((B, H)); gWx = np.zeros_like(Wx); gWr = np.zeros_like(Wr); gbg = np.zeros_like(bg)
        for t in range(N - 1, -1, -1):
            i, f, g, o = gs[t]
            tc = np.tanh(cs[t + 1])
            dc = dc + dh * o * (1 - tc * tc)
            dzz = np.concatenate([dc * g * i * (1 - i), dc * cs[t] * f * (1 - f), dc * i * (1 - g * g),
                                  dh * tc * o * (1 - o)], 1)
            gWx += dzz.T @ seq[:, t]; gWr += dzz.T @ hs[t]; gbg += dzz.sum(0)
            dh = dzz @ Wr
            dc = dc * f
        return z, [gWx, gWr, gWh, gWo, gbg, gbh, gbo]
    L = len(P) // 2
    acts = [X]
    for k in range(L):
        zk = acts[-1] @ P[k].T + P[L + k]
        acts.append(np.maximum(zk, 0) if k < L - 1 else zk)
    z = acts[-1][:, 0]
    if y is None:
        return z
    delta = ((_sig(z) - y) * w)[:, None]
    gW, gB = [None] * L, [None] * L
    for k in range(L - 1, -1, -1):
        gW[k] = delta.T @ acts[k]; gB[k] = delta.sum(0)
        if k > 0:
            delta = (delta @ P[k]) * (acts[k] > 0)
    return z, gW + gB


def train(m: Net, F: np.ndarray, y: np.ndarray, epochs: int, seed: int, l2: float, balance: bool) -> Net:
    """Adam par mini-lots de 32 ; pénalité L2 allégée quand les exemples sont nombreux (× min(1, 1 500 / n)) ;
    avec `balance`, hausses et baisses pèsent autant. Poursuit l'apprentissage de `m` (modifié sur place)."""
    rng = np.random.default_rng(seed)
    pup = float(np.clip(y.mean(), 0.05, 0.95))
    wt = np.where(y == 1, 0.5 / pup, 0.5 / (1 - pup)) if balance else np.ones(len(y))
    l2 = l2 * min(1.0, 1500 / len(y))
    X = m.x(F)
    if not m.adam:
        m.adam = [[np.zeros_like(p) for p in m.P], [np.zeros_like(p) for p in m.P], 0]
    M, V, step = m.adam
    for _ in range(epochs):
        idx = rng.permutation(len(y))
        for s0 in range(0, len(idx), BATCH):
            b = idx[s0:s0 + BATCH]
            _, G = forward(m, X[b], y[b], wt[b])
            step += 1
            c1, c2 = 1 - 0.9 ** step, 1 - 0.999 ** step
            for k, p in enumerate(m.P):
                g = G[k] / len(b) + (l2 * p if m.isW[k] else 0)
                M[k] = 0.9 * M[k] + 0.1 * g
                V[k] = 0.999 * V[k] + 0.001 * g * g
                p -= LR * (M[k] / c1) / (np.sqrt(V[k] / c2) + 1e-8)
    m.adam = [M, V, step]
    return m


def predict(nets: list[Net], F: np.ndarray) -> np.ndarray:
    return np.mean([_sig(forward(n, n.x(F))) for n in nets], 0)


def clone(n: Net) -> Net:
    return Net(n.kind, n.N, n.d, [p.copy() for p in n.P], n.isW, n.mu, n.sd, [])


# ---- walk-forward --------------------------------------------------------------------------------- #
@dataclass
class State:
    """Réseaux en cours et heure (epoch) de la bougie du dernier apprentissage (pour reprendre au fil des bougies)."""
    nets: list[Net]
    kt: int


def fit(F, y, ok, q: dict, k: int, kt: int, prev: State | None) -> State:
    """Apprend à la bougie k sur les exemples dont le résultat est connu (j + h ≤ k), les `mem` plus récents."""
    h = q["h"]
    js = np.flatnonzero(ok[:max(0, k - h + 1)])[-q["mem"]:]
    Fk, yk = F[js], y[js]
    out = []
    for s in range(q["ens"]):
        seed = 1 + s * 7919 + k
        if prev is None:
            net = new_net(q["model"], q["n"], Fk, np.random.default_rng(seed))
            ep = q["epochs"]
        else:
            net = clone(prev.nets[s])
            ep = max(2, round(q["epochs"] / 5))     # réapprentissage : on part du réseau précédent
        out.append(train(net, Fk, yk, ep, seed, L2[q["model"]], q["balance"] == 1))
    return State(out, kt)


def labels(c: np.ndarray, X: np.ndarray, h: int):
    n = len(c)
    y = np.zeros(n, dtype=np.int64); ok = np.zeros(n, dtype=bool)
    fut = np.full(n, np.nan); fut[:n - h] = c[h:]
    valid = ~np.isnan(X).any(1) & ~np.isnan(fut) & (fut != c)
    y[valid] = (fut[valid] > c[valid]).astype(np.int64)
    ok[valid] = True
    return y, ok


def run(t, o, h, l, c, q: dict, start: int, state: State | None = None, min_train: int = 300):
    """Probabilités pour les bougies d'indice ≥ start (None avant). Réapprend toutes les `retrain` bougies.
    `state` : réseaux déjà appris (reprise) ; renvoie (probas, état final)."""
    X = features(t, o, h, l, c, q["n"], q["extra"] == 1)
    y, ok = labels(c, X, q["h"])
    n = len(c)
    prob: list[float | None] = [None] * n
    have = ~np.isnan(X).any(1)
    st = state
    k = int(np.searchsorted(t, st.kt)) if st is not None else -1
    for i in range(start, n):
        if not have[i]:
            continue
        if st is None or i - k >= q["retrain"]:
            if ok[:max(0, i - q["h"] + 1)].sum() < min_train:
                continue
            st = fit(X, y, ok, q, i, int(t[i]), st)
            k = i
        prob[i] = float(predict(st.nets, X[i:i + 1])[0])
    return prob, st
