"""
Réglages de l'IA « direction du marché » calculée par le moteur (commun à l'API et au moteur).
Les mêmes réglages normalisés = le même modèle (clé unique dans ai_models).
"""

MODEL_NAMES = ["Logistique", "Dense 16", "Dense 32-16", "Dense 64-32-16", "CNN 1D", "LSTM"]
CNN = 4
DEFAULTS = {"model": 1, "h": 6, "n": 10, "balance": 1, "extra": 0, "ens": 3, "epochs": 10, "retrain": 100, "mem": 20000}
LIMITS = {"model": (0, len(MODEL_NAMES) - 1), "h": (1, 100), "n": (3, 30), "balance": (0, 1), "extra": (0, 1),
          "ens": (1, 5), "epochs": (1, 50), "retrain": (20, 1000), "mem": (500, 50000)}
# réglages optionnels : présents dans la clé seulement s'ils sont activés (les configurations existantes gardent
# la même clé)
#   task = 1 : fourchette de prix (quantiles du prix dans h bougies) au lieu de la seule direction
#   mtf  = 1 : entrées en plus tirées des unités de temps supérieures (bougies clôturées uniquement)
OPTIONAL = ("task", "mtf")
QUANTILES = [0.1, 0.25, 0.5, 0.75, 0.9]
TIMEFRAMES = [60, 300, 900, 3600, 14400, 86400]


def higher_tfs(tf: int) -> list[int]:
    """Unités de temps supérieures utilisées par l'option multi-UT (les 3 suivantes au plus)."""
    return [x for x in TIMEFRAMES if x > tf][:3]


def normalize(p: dict) -> dict:
    """Réglages qui changent l'apprentissage, bornés et arrondis (les autres clés sont ignorées)."""
    q = {}
    for k, d in DEFAULTS.items():
        v = p.get(k)
        try:
            v = int(round(float(v))) if v is not None else d
        except (TypeError, ValueError):
            v = d
        lo, hi = LIMITS[k]
        q[k] = min(max(v, lo), hi)
    if q["model"] == CNN:
        q["n"] = max(q["n"], 5)                 # 2 convolutions de largeur 3
    for k in OPTIONAL:
        try:
            if p.get(k) is not None and float(p[k]) >= 1:
                q[k] = 1
        except (TypeError, ValueError):
            pass
    return q
