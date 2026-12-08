"""
Calendrier économique (news) : récupéré toutes les heures et enregistré dans `economic_events`.

Source : calendrier hebdomadaire public de Forex Factory (JSON, semaine en cours seulement ; l'API Deriv n'en
fournit plus). Champs : titre, devise, heure, impact (High / Medium / Low / Holiday), prévision, précédent.
La source ne donne PAS la valeur publiée (« actual ») : la colonne existe mais reste vide pour l'instant.
L'historique se construit au fil des semaines à partir de la mise en service.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import urllib.request
from datetime import datetime

import asyncpg

log = logging.getLogger("news")

NEWS_URL = os.getenv("NEWS_URL", "https://nfs.faireconomy.media/ff_calendar_thisweek.json")
NEWS_EVERY_S = int(os.getenv("NEWS_EVERY_S", "3600"))
SOURCE = "forexfactory"
IMPACTS = {"High": "high", "Medium": "medium", "Low": "low", "Holiday": "holiday"}


def _download() -> list[dict]:
    req = urllib.request.Request(NEWS_URL, headers={"User-Agent": "Mozilla/5.0 (compatible; calendrier)"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())


def parse(raw: list[dict]) -> list[tuple]:
    """(source, ts, devise, titre, impact, prévision, précédent) ; les lignes illisibles sont ignorées"""
    rows = []
    for x in raw:
        try:
            ts = datetime.fromisoformat(x["date"])
        except (KeyError, TypeError, ValueError):
            continue
        cur, title = (x.get("country") or "").upper(), (x.get("title") or "").strip()
        if not cur or not title or ts.tzinfo is None:
            continue
        rows.append((SOURCE, ts, cur, title, IMPACTS.get(x.get("impact"), "low"),
                     x.get("forecast") or None, x.get("previous") or None))
    return rows


async def refresh(pool: asyncpg.Pool) -> int:
    rows = parse(await asyncio.to_thread(_download))
    async with pool.acquire() as con:
        await con.executemany("""
            INSERT INTO economic_events(source, ts, currency, title, impact, forecast, previous)
            VALUES($1,$2,$3,$4,$5,$6,$7)
            ON CONFLICT (source, ts, currency, title) DO UPDATE SET
              impact=EXCLUDED.impact, forecast=EXCLUDED.forecast, previous=EXCLUDED.previous, updated_at=now()""", rows)
    return len(rows)


async def news_loop(pool: asyncpg.Pool):
    while True:
        try:
            n = await refresh(pool)
            log.info("Calendrier économique : %d événements à jour", n)
            wait = NEWS_EVERY_S
        except Exception as e:  # noqa: BLE001 — source externe : on réessaie plus tard
            log.warning("Calendrier économique indisponible (%s), nouvel essai dans 10 min", e)
            wait = 600
        await asyncio.sleep(wait)
