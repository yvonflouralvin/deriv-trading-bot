"""
Actifs calculés à partir d'autres actifs (Deriv ne les propose pas).

DXY (indice dollar US, ICE) : moyenne géométrique pondérée de 6 devises face au dollar
    DXY = 50,14348112 × EURUSD^-0,576 × USDJPY^0,136 × GBPUSD^-0,119 × USDCAD^0,091 × USDSEK^0,042 × USDCHF^0,036
Deriv ne cote pas USD/SEK : on l'écrit USDSEK = EURSEK / EURUSD en tenant EUR/SEK pour constant (variable
DXY_EURSEK). EUR/USD prend alors l'exposant -0,618 et la constante est multipliée par EURSEK^0,042.
Erreur : 0,042 × la variation relative d'EUR/SEK (EUR/SEK qui bouge de 5 % ≈ 0,2 % sur le niveau du DXY, et un
décalage presque constant sur quelques jours) ; les mouvements à court terme sont quasi identiques au vrai DXY.

En direct, le DXY est recalculé à chaque tick d'une composante (valeur exacte de la formule).
Pour l'historique, on ne dispose que des bougies des composantes : ouverture et clôture sont exactes, les
extrêmes sont approchés en supposant que les extrêmes des composantes sont simultanés (les paires en dollar sont
très corrélées) ; on part des bougies 5 min (1 min pour l'UT 1 min) pour limiter cette approximation.
"""

import math
import os

EURSEK = float(os.getenv("DXY_EURSEK", "11.0"))

DERIVED: dict[str, dict] = {
    "DXY": {
        "name": "Indice dollar DXY (recalculé)",
        "market": "derived", "market_display": "Calculés", "submarket_display": "Indice dollar",
        "pip": 0.001,
        "const": 50.14348112 * EURSEK ** 0.042,
        "weights": {
            "frxEURUSD": -0.576 - 0.042,     # -0,042 : part de USD/SEK = EURSEK / EURUSD
            "frxUSDJPY": 0.136,
            "frxGBPUSD": -0.119,
            "frxUSDCAD": 0.091,
            "frxUSDCHF": 0.036,
        },
    },
}


def components(symbol: str) -> list[str]:
    return list(DERIVED[symbol]["weights"])


def value(symbol: str, quotes: dict[str, float]) -> float | None:
    """Valeur à partir des derniers prix des composantes (None si une composante manque)."""
    d = DERIVED[symbol]
    log = math.log(d["const"])
    for sym, w in d["weights"].items():
        q = quotes.get(sym)
        if not q or q <= 0:
            return None
        log += w * math.log(q)
    return round(math.exp(log), 3)          # le DXY est coté à 3 décimales


def bar(symbol: str, comp: dict[str, tuple]) -> tuple[float, float, float, float]:
    """Bougie (o, h, l, c) à partir des bougies (o, h, l, c) des composantes sur la même période."""
    w = DERIVED[symbol]["weights"]
    o = value(symbol, {s: c[0] for s, c in comp.items()})
    c = value(symbol, {s: x[3] for s, x in comp.items()})
    # extrêmes supposés simultanés : exposant positif → le plus haut de la composante fait monter l'indice
    h = value(symbol, {s: (x[1] if w[s] > 0 else x[2]) for s, x in comp.items()})
    lo = value(symbol, {s: (x[2] if w[s] > 0 else x[1]) for s, x in comp.items()})
    return o, max(h, o, c), min(lo, o, c), c


def build(symbol: str, series: dict[str, list[tuple]]) -> list[tuple]:
    """Bougies de l'actif calculé à partir des séries (t, o, h, l, c) des composantes, même UT.

    Une composante sans bougie à l'instant t (aucun tick dans la minute) garde sa dernière clôture
    (o = h = l = c). Rien n'est produit tant que toutes les composantes n'ont pas été vues au moins une fois,
    ni aux instants où aucune composante ne cote (marché fermé).
    """
    comps = components(symbol)
    by_t: dict[int, dict[str, tuple]] = {}
    for sym in comps:
        for t, o, h, lo, c in series.get(sym, []):
            by_t.setdefault(t, {})[sym] = (o, h, lo, c)
    last: dict[str, float] = {}
    out = []
    for t in sorted(by_t):
        cur = by_t[t]
        for sym, x in cur.items():
            last[sym] = x[3]
        if len(last) < len(comps):
            continue
        comp = {s: cur.get(s) or (last[s],) * 4 for s in comps}
        out.append((t, *bar(symbol, comp)))
    return out


def aggregate(bars: list[tuple], tf: int) -> list[tuple]:
    """Regroupe des bougies (t, o, h, l, c) triées en bougies de tf secondes."""
    out: list[list] = []
    for t, o, h, lo, c in bars:
        b = t - t % tf
        if out and out[-1][0] == b:
            x = out[-1]
            x[2], x[3], x[4] = max(x[2], h), min(x[3], lo), c
        else:
            out.append([b, o, h, lo, c])
    return [tuple(x) for x in out]
