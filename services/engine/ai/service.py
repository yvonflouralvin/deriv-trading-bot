"""
Service IA du moteur : pour chaque configuration active de ai_models (créée à la demande par le Monitor),
calcule les probabilités « direction du marché » sur les bougies clôturées et les enregistre dans ai_predictions.

- Première fois (ou si le calcul a changé de VERSION) : walk-forward sur les BACKFILL dernières bougies, appris sur
  l'historique qui précède (jusqu'à `mem` exemples).
- Ensuite : à chaque nouvelle bougie clôturée, une prédiction ; réapprentissage toutes les `retrain` bougies.
- Les calculs tournent dans des PROCESSUS séparés (2) : le trading (paper / démo) du moteur n'est jamais ralenti, et
  chaque configuration est une tâche indépendante (un premier calcul long, jusqu'à ~5 min pour un LSTM, ne bloque pas
  les mises à jour des autres).
- Les réseaux appris sont sauvegardés en base (ai_models.state) : un redémarrage du moteur reprend sans réapprendre.
- Une configuration non consultée depuis IDLE_DAYS jours est mise en pause (enabled = false).
"""

import asyncio
import json
import logging
import multiprocessing as mp
import os
import pickle
import time
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone

import asyncpg
import numpy as np

from . import nets, scan

log = logging.getLogger("ai")

MAX_ACTIVE = int(os.getenv("AI_MAX_MODELS", "30"))   # même valeur que l'API
SCAN_WORKERS = int(os.getenv("AI_SCAN_WORKERS", "3"))   # processus pour les explorations de réglages
SCAN_EVAL = 5000                                        # bougies évaluées par une exploration
BACKFILL = 2000          # bougies passées couvertes à la création d'une configuration
IDLE_DAYS = 7
CYCLE_S = 15


def _ts(epoch: int) -> datetime:
    return datetime.fromtimestamp(epoch, tz=timezone.utc)


def _scan_job(arrays, q, ev, tf, higher):
    """Une case de l'exploration (exécutée dans un processus de calcul)."""
    t, o, h, l, c = arrays
    return scan.evaluate(t, o, h, l, c, q, ev, tf=tf, higher=higher)


def _job(arrays, q, start, state, tf=0, higher=None):
    """Exécuté dans le processus de calcul."""
    t, o, h, l, c = arrays
    t0 = time.monotonic()
    prob, st = nets.run(t, o, h, l, c, q, start, state, tf=tf, higher=higher)
    return prob[start:], st, time.monotonic() - t0


class AiService:
    def __init__(self, pool: asyncpg.Pool):
        self.pool = pool
        self.wake = asyncio.Event()
        self.states: dict[int, tuple[int, nets.State]] = {}     # id → (version, réseaux en mémoire)
        self.executor = ProcessPoolExecutor(2, mp_context=mp.get_context("spawn"))
        self.running: set[int] = set()                         # configurations en cours de calcul
        self.scan_ex: ProcessPoolExecutor | None = None         # créé à la première exploration
        self.scan_wake = asyncio.Event()
        self.saved: set[int] = set()                           # réseaux à jour en base

    def shutdown(self):
        self.executor.shutdown(wait=False, cancel_futures=True)
        if self.scan_ex is not None:
            self.scan_ex.shutdown(wait=False, cancel_futures=True)

    def notify(self, *_):
        self.wake.set()

    def notify_scan(self, *_):
        self.scan_wake.set()

    # ---- exploration des réglages ----------------------------------------------------------------------
    async def scan_loop(self):
        """Traite les explorations demandées (une à la fois ; ses cases en parallèle dans SCAN_WORKERS processus)."""
        async with self.pool.acquire() as con:            # explorations interrompues par un redémarrage : on reprend
            await con.execute("UPDATE ai_scans SET status='pending', progress=0 WHERE status='running'")
        while True:
            try:
                async with self.pool.acquire() as con:
                    r = await con.fetchrow("SELECT * FROM ai_scans WHERE status='pending' ORDER BY id LIMIT 1")
                if r is not None:
                    await self.run_scan(r)
                    continue
            except Exception:  # noqa: BLE001
                log.exception("Exploration IA")
            try:
                await asyncio.wait_for(self.scan_wake.wait(), 30)
            except TimeoutError:
                pass
            self.scan_wake.clear()

    async def run_scan(self, r):
        sid, symbol, tf = r["id"], r["symbol"], r["tf"]
        base = nets.normalize(json.loads(r["params"]) if isinstance(r["params"], str) else dict(r["params"]))
        now = int(time.time())
        if base.get("task") == 2:
            async with self.pool.acquire() as con:
                await con.execute("UPDATE ai_scans SET status='error', error=$2, finished_at=now() WHERE id=$1", sid,
                                  "exploration non disponible pour le signal « IA : retournement »")
            return
        need = base["mem"] + max(scan.GRID_H) + 150 + SCAN_EVAL
        async with self.pool.acquire() as con:
            await con.execute("UPDATE ai_scans SET status='running', progress=0, error=NULL WHERE id=$1", sid)
            rows = await con.fetch("""
                SELECT extract(epoch FROM ts)::bigint AS t, open, high, low, close FROM candles
                WHERE symbol=$1 AND tf=$2 AND ts + make_interval(secs => $2) <= to_timestamp($3)
                  AND (extract(epoch FROM ts)::bigint % tf) = 0
                ORDER BY ts DESC LIMIT $4""", symbol, tf, now, need)
        rows = list(reversed(rows))
        if len(rows) < 2500:
            async with self.pool.acquire() as con:
                await con.execute("UPDATE ai_scans SET status='error', error=$2, finished_at=now() WHERE id=$1", sid,
                                  f"pas assez de bougies ({len(rows)}, il en faut au moins 2 500)")
            return
        arr = [np.array([x[k] for x in rows], dtype=float) for k in ("t", "open", "high", "low", "close")]
        ev = min(SCAN_EVAL, len(rows) - 1500)                  # le reste sert d'historique d'apprentissage
        higher = None
        if base.get("mtf"):
            higher = []
            async with self.pool.acquire() as con:
                for TF in nets.higher_tfs(tf):
                    hr = await con.fetch("""
                        SELECT extract(epoch FROM ts)::bigint AS t, open, high, low, close FROM candles
                        WHERE symbol=$1 AND tf=$2 AND ts >= to_timestamp($3) AND ts + make_interval(secs => $2) <= to_timestamp($4)
                          AND (extract(epoch FROM ts)::bigint % tf) = 0 ORDER BY ts""",
                                         symbol, TF, int(arr[0][0]) - 70 * TF, now)
                    higher.append((TF, *[np.array([x[k] for x in hr], dtype=float)
                                         for k in ("t", "open", "high", "low", "close")]))
        if self.scan_ex is None:
            self.scan_ex = ProcessPoolExecutor(SCAN_WORKERS, mp_context=mp.get_context("spawn"))
        combos = [(hh, nn) for hh in scan.GRID_H for nn in scan.GRID_N]
        cells: list[dict] = []
        t0 = time.monotonic()
        meta = {"grid_h": scan.GRID_H, "grid_n": scan.GRID_N, "eval": ev, "split": scan.SPLIT,
                "from": int(arr[0][len(rows) - ev]), "to": int(arr[0][-1]), "cells": cells}
        loop = asyncio.get_running_loop()
        futs = [loop.run_in_executor(self.scan_ex, _scan_job, arr, nets.normalize({**base, "h": hh, "n": nn}), ev, tf, higher)
                for hh, nn in combos]
        for f in asyncio.as_completed(futs):
            try:
                cells.append(await f)
            except Exception as e:  # noqa: BLE001
                log.exception("Exploration IA %s : case en erreur", sid)
                meta["error"] = str(e)[:300]
            async with self.pool.acquire() as con:
                await con.execute("UPDATE ai_scans SET progress=$2, result=$3 WHERE id=$1", sid,
                                  len(cells) / len(combos), json.dumps(meta))
        async with self.pool.acquire() as con:
            await con.execute("UPDATE ai_scans SET status=$2, finished_at=now(), progress=1, result=$3 WHERE id=$1", sid,
                              "done" if cells else "error", json.dumps(meta))
        log.info("Exploration IA %s %s %ss : %d cases en %.0f s", sid, symbol, tf, len(cells), time.monotonic() - t0)

    async def loop(self):
        while True:
            try:
                await self.cycle()
            except Exception:  # noqa: BLE001
                log.exception("Cycle IA")
            try:
                await asyncio.wait_for(self.wake.wait(), CYCLE_S)
            except TimeoutError:
                pass
            self.wake.clear()

    async def cycle(self):
        async with self.pool.acquire() as con:
            paused = await con.fetch("""UPDATE ai_models SET enabled = false
                WHERE enabled AND last_requested < now() - make_interval(days => $1) RETURNING id""", IDLE_DAYS)
            for r in paused:
                self.states.pop(r["id"], None)
                log.info("IA : configuration %s mise en pause (non consultée depuis %d jours)", r["id"], IDLE_DAYS)
            paused = await con.fetch("SELECT id FROM ai_models WHERE NOT enabled")
            for r in paused:                                   # pause décidée par l'API : on libère la mémoire
                self.states.pop(r["id"], None)
            rows = await con.fetch("""SELECT id, symbol, tf, params, version, status, last_trained FROM ai_models
                                     WHERE enabled ORDER BY last_requested DESC LIMIT $1""", MAX_ACTIVE)
        for r in rows:
            if r["id"] not in self.running:
                self.running.add(r["id"])
                asyncio.create_task(self.guarded(r))

    async def guarded(self, r):
        try:
            await self.update(r)
        except Exception as e:  # noqa: BLE001
            log.exception("IA : configuration %s en erreur", r["id"])
            async with self.pool.acquire() as con:
                await con.execute("UPDATE ai_models SET status='error', error=$2 WHERE id=$1", r["id"], str(e)[:500])
        finally:
            self.running.discard(r["id"])

    async def update(self, r):
        mid, symbol, tf = r["id"], r["symbol"], r["tf"]
        q = nets.normalize(json.loads(r["params"]) if isinstance(r["params"], str) else dict(r["params"]))
        if q.get("task") == 2:
            q["barrier"] = q["pips"] * nets.pip_size(symbol)      # objectif / stop en prix
        full = r["version"] != nets.VERSION
        now = int(time.time())
        async with self.pool.acquire() as con:
            last = None if full else await con.fetchval(
                "SELECT extract(epoch FROM max(ts))::bigint FROM ai_predictions WHERE model_id=$1", mid)
            full = full or last is None
            newest = await con.fetchval("""
                SELECT extract(epoch FROM max(ts))::bigint FROM candles
                WHERE symbol=$1 AND tf=$2 AND ts + make_interval(secs => $2) <= to_timestamp($3)
                  AND (extract(epoch FROM ts)::bigint % tf) = 0""", symbol, tf, now)
            if newest is None or (not full and newest <= last):
                return
            if full:
                await con.execute("UPDATE ai_models SET status='training', error=NULL WHERE id=$1", mid)
            # historique d'apprentissage + marge de calcul des entrées (MM50, ATR) + bougies à prédire
            todo = BACKFILL if full else max(1, (newest - last) // tf + 1)
            need = q["mem"] + q["h"] + 120 + todo
            rows = await con.fetch("""
                SELECT extract(epoch FROM ts)::bigint AS t, open, high, low, close FROM candles
                WHERE symbol=$1 AND tf=$2 AND ts + make_interval(secs => $2) <= to_timestamp($3)
                  AND (extract(epoch FROM ts)::bigint % tf) = 0
                ORDER BY ts DESC LIMIT $4""", symbol, tf, now, need)
        rows.reverse()
        if len(rows) < 500:
            async with self.pool.acquire() as con:
                await con.execute("UPDATE ai_models SET status='waiting', error=$2 WHERE id=$1", mid,
                                  f"pas assez de bougies ({len(rows)}, il en faut au moins 500)")
            return
        arr = [np.array([x[k] for x in rows], dtype=float) for k in ("t", "open", "high", "low", "close")]
        t = arr[0]
        if full:
            start = max(0, len(rows) - BACKFILL)
            state = None
        else:
            start = int(np.searchsorted(t, last, side="right"))
            mem = self.states.get(mid)
            state = mem[1] if mem and mem[0] == nets.VERSION else None
            blob = None
            if state is None:
                async with self.pool.acquire() as con:
                    blob = await con.fetchval("SELECT state FROM ai_models WHERE id=$1", mid)
            if blob is not None:
                try:
                    state = pickle.loads(blob)               # réseaux sauvegardés (données du moteur lui-même)
                    self.saved.add(mid)
                except Exception:  # noqa: BLE001
                    log.warning("IA %s : réseaux sauvegardés illisibles, réapprentissage", mid)
        if start >= len(rows):
            return
        higher = None
        if q.get("mtf"):
            # bougies CLÔTURÉES des UT supérieures couvrant la période (+ 70 bougies de démarrage des calculs)
            higher = []
            async with self.pool.acquire() as con:
                for TF in nets.higher_tfs(tf):
                    hr = await con.fetch("""
                        SELECT extract(epoch FROM ts)::bigint AS t, open, high, low, close FROM candles
                        WHERE symbol=$1 AND tf=$2 AND ts >= to_timestamp($3) AND ts + make_interval(secs => $2) <= to_timestamp($4)
                          AND (extract(epoch FROM ts)::bigint % tf) = 0 ORDER BY ts""",
                                         symbol, TF, int(t[0]) - 70 * TF, now)
                    higher.append((TF, *[np.array([x[k] for x in hr], dtype=float)
                                         for k in ("t", "open", "high", "low", "close")]))
        loop = asyncio.get_running_loop()
        prob, st, secs = await loop.run_in_executor(self.executor, _job, arr, q, start, state, tf, higher)
        saved = None
        if st is not None:
            self.states[mid] = (nets.VERSION, st)
            if st is not state or mid not in self.saved:          # réappris (ou jamais sauvegardé) : on sauvegarde
                saved = pickle.dumps(nets.State([nets.clone(n) for n in st.nets], st.kt))
        recs = [(mid, _ts(int(t[start + k])), float(p[0]), p[1]) if isinstance(p, tuple)
                else (mid, _ts(int(t[start + k])), float(p), None) for k, p in enumerate(prob) if p is not None]
        async with self.pool.acquire() as con:
            async with con.transaction():
                if recs:
                    await con.executemany("""INSERT INTO ai_predictions(model_id, ts, prob, q) VALUES($1, $2, $3, $4)
                        ON CONFLICT (model_id, ts) DO UPDATE SET prob = EXCLUDED.prob, q = EXCLUDED.q""", recs)
                await con.execute("""UPDATE ai_models SET status=$2, error=$3, version=$4, last_trained=now(),
                                     state = coalesce($5, state) WHERE id=$1""", mid, "ready" if recs or not full else "waiting",
                                  None if recs or not full else "aucune prédiction possible (historique trop court ?)",
                                  nets.VERSION, saved)
        if saved is not None:
            self.saved.add(mid)
        if full:
            kind = {1: "fourchette", 2: f"objectif {q.get('pips')} pips avant stop"}.get(q.get("task"), "direction") \
                + (" multi-UT" if q.get("mtf") else "")
            log.info("IA %s %s %ss (%s %s, h=%d) : %d prédictions calculées en %.0f s", mid, symbol, tf, kind,
                     nets.MODEL_NAMES[q["model"]], q["h"], len(recs), secs)
