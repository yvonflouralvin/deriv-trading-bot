"""
Réglages de l'IA « direction du marché » calculée par le moteur (commun à l'API et au moteur).
Les mêmes réglages normalisés = le même modèle (clé unique dans ai_models).
"""

MODEL_NAMES = ["Logistique", "Dense 16", "Dense 32-16", "Dense 64-32-16", "CNN 1D", "LSTM"]
CNN = 4
DEFAULTS = {"model": 1, "h": 6, "n": 10, "balance": 1, "extra": 0, "ens": 3, "epochs": 10, "retrain": 100, "mem": 20000}
LIMITS = {"model": (0, len(MODEL_NAMES) - 1), "h": (1, 100), "n": (3, 30), "balance": (0, 1), "extra": (0, 1),
          "ens": (1, 5), "epochs": (1, 50), "retrain": (20, 1000), "mem": (500, 50000)}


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
    return q
