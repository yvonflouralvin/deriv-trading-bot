"""
Exploration des réglages de l'IA (horizon h × bougies en entrée n) pour une paire / UT : même calcul walk-forward que
les indicateurs (aucune donnée future), évalué selon les règles de méthode du projet :

- épisodes indépendants : une prédiction toutes les h bougies (pas de chevauchement des résultats) ;
- choix sur les 70 % les plus anciens de la période évaluée, confirmation sur les 30 % récents ;
- référence simple :
    direction  → « le prix continue dans le sens des h dernières bougies » (ou l'inverse, si l'inverse était
                 meilleur sur les 70 % anciens) ;
    fourchette → fourchette « naïve » : quantiles passés des mouvements sur h bougies (en ATR), sans réseau ;
- marge d'erreur à 95 % sur les épisodes des 30 % récents.
"""

from __future__ import annotations

import math

import numpy as np

from . import nets

GRID_H = [1, 3, 6, 12, 24]
GRID_N = [5, 10, 20, 30]
SPLIT = 0.7


def _mean_ci(x):
    x = np.asarray(x, dtype=float)
    if len(x) < 2:
        return (float(x.mean()) if len(x) else None), None, int(len(x))
    return float(x.mean()), float(1.96 * x.std(ddof=1) / math.sqrt(len(x))), int(len(x))


def evaluate(t, o, h, l, c, q: dict, ev: int, tf: int = 0, higher=None) -> dict:
    """Calcule les prédictions sur les `ev` dernières bougies et renvoie les scores (70 % / 30 %) de ces réglages."""
    n = len(c)
    start = max(0, n - ev)
    pr, _ = nets.run(t, o, h, l, c, q, start, tf=tf, higher=higher)
    H = q["h"]
    E = n - start
    cut = start + int(E * SPLIT)
    if q.get("task") == 1:
        return {**_eval_range(pr, o, h, l, c, H, start, cut), "n": q["n"]}
    sel, val, rs, rv = [], [], [], []
    for i in range(start, n - H, H):
        p = pr[i]
        if p is None or c[i + H] == c[i] or i - H < 0:
            continue
        up = c[i + H] > c[i]
        hit = (p > 0.5) == up
        ref = None if c[i] == c[i - H] else (c[i] > c[i - H]) == up
        (sel if i + H <= cut else val).append(hit)
        if ref is not None:
            (rs if i + H <= cut else rv).append(ref)
    a1 = _mean_ci(sel); a2 = _mean_ci(val)
    r1 = _mean_ci(rs)
    inv = r1[0] is not None and r1[0] < 0.5                    # l'inverse (retour) était meilleur sur les 70 %
    r2 = _mean_ci([not x for x in rv] if inv else rv)
    return {"h": H, "n": q["n"], "kind": "direction", "sel": a1[0], "val": a2[0], "val_ci": a2[1], "val_n": a2[2],
            "sel_n": a1[2], "ref": "retour" if inv else "continuation", "ref_sel": (1 - r1[0]) if inv and r1[0] is not None else r1[0],
            "ref_val": r2[0], "ref_val_ci": r2[1]}


def _eval_range(pr, o, h, l, c, H, start, cut):
    tau = nets.TAUS
    atr = nets._wilder(o, h, l, c)[0]
    n = len(c)
    mv = np.full(n, np.nan)
    ok = ~np.isnan(atr) & (atr > 0)
    mv[:n - H] = np.where(ok[:n - H], (c[H:] - c[:n - H]) / np.where(ok[:n - H], atr[:n - H], 1), np.nan)
    g_sel, g_val, cov_sel, cov_val, ncov_val = [], [], [], [], []

    def pin(qq, f, a):
        u = (f - np.asarray(qq)) / a
        return float(np.maximum(tau * u, (tau - 1) * u).sum())

    for i in range(start, n - H, H):
        p = pr[i]
        if p is None or not ok[i]:
            continue
        past = mv[max(0, i - H - 20000):i - H + 1]
        past = past[~np.isnan(past)]
        if len(past) < 100:
            continue
        nq = c[i] + np.quantile(past, tau) * atr[i]
        qq, f = p[1], c[i + H]
        lm, ln = pin(qq, f, atr[i]), pin(nq, f, atr[i])
        inside = qq[0] <= f <= qq[4]
        if i + H <= cut:
            g_sel.append((lm, ln)); cov_sel.append(inside)
        else:
            g_val.append((lm, ln)); cov_val.append(inside); ncov_val.append(nq[0] <= f <= nq[4])

    def gain(v):
        if len(v) < 2:
            return None, None
        a = np.array(v)
        d = (a[:, 1] - a[:, 0]) / a[:, 1].mean() * 100            # gain (%) sur la perte de la fourchette naïve
        return float(d.mean()), float(1.96 * d.std(ddof=1) / math.sqrt(len(d)))
    s1, _ = gain(g_sel); s2, ci2 = gain(g_val)
    return {"h": H, "kind": "range", "sel": s1, "val": s2, "val_ci": ci2, "val_n": len(g_val), "sel_n": len(g_sel),
            "cov_sel": float(np.mean(cov_sel)) if cov_sel else None, "cov_val": float(np.mean(cov_val)) if cov_val else None,
            "ref_cov_val": float(np.mean(ncov_val)) if ncov_val else None}
