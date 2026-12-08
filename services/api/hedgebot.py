"""
Robot « RSI/BOL + Hedging » sur un compte SIMULÉ — aucun ordre n'est envoyé à Deriv.

Règles (définies avec Yvon) :
  1. Signal RSI/BOL à la clôture d'une bougie de l'UT du robot (par défaut H1) :
     RSI(14) < 40 et plus bas <= bande basse de Bollinger(20, 2) -> achat ;
     RSI(14) > 70 et plus haut >= bande haute -> vente. Un seul cycle à la fois par robot.
  2. Position d'origine ouverte au marché, SANS stop-loss. Objectif +10 pips (tant qu'aucun hedge n'a été ouvert).
  3. Si la position d'origine perd 20 pips : ordre de couverture (hedge) en sens opposé, même volume.
  4. Hedge à +10 pips : on le ferme et on en rouvre IMMÉDIATEMENT un autre dans la même direction.
  5. Hedge qui repasse sous zéro (le prix revient au-delà de son point d'ouverture) : on le ferme au prix du marché
     (perte limitée à l'écart et au glissement). Un nouveau hedge
     ne s'ouvre que si le prix revient au-delà de ce niveau, de `rearm` pips (2 par défaut : évite d'ouvrir et de
     fermer en boucle au même prix).
  6. Fin du cycle : dès que le total du cycle (positions fermées + positions ouvertes, commissions comprises) revient
     à zéro ou plus, on ferme tout. Puis le robot attend le signal suivant.
Un robot désactivé n'ouvre plus de cycle mais continue de gérer le cycle en cours jusqu'à sa fin.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
from datetime import datetime

import asyncpg

from sim import SimBook, pip_size

log = logging.getLogger("hedgebot")

DEFAULTS = {"rsi": 14, "buy": 40, "sell": 70, "bb": 20, "k": 2.0,
            "tp": 10.0, "trigger": 20.0, "hedge_tp": 10.0, "rearm": 2.0}


# --------------------------------------------------------------------------- #
# Signal RSI/BOL (mêmes calculs que l'outil du Monitor)
# --------------------------------------------------------------------------- #
def rsi_last(c: list[float], n: int) -> float | None:
    if len(c) <= n:
        return None
    g = l = 0.0
    for i in range(1, n + 1):
        d = c[i] - c[i - 1]
        g += max(d, 0); l += max(-d, 0)
    g /= n; l /= n
    for i in range(n + 1, len(c)):
        d = c[i] - c[i - 1]
        g = (g * (n - 1) + max(d, 0)) / n; l = (l * (n - 1) + max(-d, 0)) / n
    return 100.0 if l == 0 else 100 - 100 / (1 + g / l)


def bands_last(c: list[float], n: int, k: float) -> tuple[float, float] | None:
    if len(c) < n:
        return None
    w = c[-n:]; m = sum(w) / n; sd = math.sqrt(sum((x - m) ** 2 for x in w) / n)
    return m - k * sd, m + k * sd


def rsibol_signal(bars: list[dict], p: dict) -> tuple[str, str] | None:
    """Signal sur la DERNIÈRE bougie de `bars` (bougies clôturées, ordre chronologique)."""
    c = [b["close"] for b in bars]
    r, bb = rsi_last(c, int(p["rsi"])), bands_last(c, int(p["bb"]), float(p["k"]))
    if r is None or bb is None:
        return None
    lo, up = bb
    last = bars[-1]
    if r < p["buy"] and last["low"] <= lo:
        return "buy", f"RSI {r:.1f} · bande basse {lo:.5f}"
    if r > p["sell"] and last["high"] >= up:
        return "sell", f"RSI {r:.1f} · bande haute {up:.5f}"
    return None


# --------------------------------------------------------------------------- #
# Robots
# --------------------------------------------------------------------------- #
class HedgeBots:
    def __init__(self, pool: asyncpg.Pool, sim: SimBook, notify):
        self.pool = pool
        self.sim = sim
        self.notify = notify
        self.bots: dict[int, dict] = {}          # robots non archivés (actifs ou avec un cycle ouvert)
        self.bucket: dict[int, int] = {}         # dernière bougie vue par robot
        self.locks: dict[int, asyncio.Lock] = {}
        self.pending: dict[int, dict] = {}
        self.closed: dict[int, int] = {}        # clôture de bougie repérée sur un tick sauté       # tick arrivé pendant un traitement : rejoué juste après

    async def reload(self):
        async with self.pool.acquire() as con:
            rows = await con.fetch("""SELECT b.*, EXISTS(SELECT 1 FROM hedge_cycles c WHERE c.bot_id=b.id AND c.status='open') AS busy
                                      FROM hedge_bots b WHERE NOT b.archived AND (b.enabled OR EXISTS(
                                        SELECT 1 FROM hedge_cycles c WHERE c.bot_id=b.id AND c.status='open'))""")
        self.bots = {r["id"]: {**dict(r), "params": {**DEFAULTS, **json.loads(r["params"] or "{}")}} for r in rows}
        for i in self.bots:
            self.locks.setdefault(i, asyncio.Lock())
        log.info("Robots RSI/BOL + hedging : %s", ", ".join(f"#{b['id']} {b['symbol']}" for b in self.bots.values()) or "aucun")

    def on_tick(self, m: dict):
        for b in list(self.bots.values()):
            if b["symbol"] != m["s"]:
                continue
            lock = self.locks[b["id"]]
            if lock.locked():                   # traitement en cours : on garde le tick (en conservant une bougie clôturée)
                prev = self.pending.get(b["id"])
                self.pending[b["id"]] = m
                if prev is not None:
                    self._keep_close(b, prev)
                continue
            asyncio.create_task(self._run(b, m, lock))

    def _keep_close(self, b: dict, m: dict):
        """un tick sauté qui ouvrait une nouvelle bougie : on note la clôture pour ne pas perdre le signal"""
        c = (m.get("c") or {}).get(str(b["tf"]))
        if c and c[0] > self.bucket.get(b["id"], c[0]):
            self.closed[b["id"]] = c[0]
            self.bucket[b["id"]] = c[0]

    async def _run(self, b: dict, m: dict, lock: asyncio.Lock):
        async with lock:
            while m is not None:
                try:
                    await self.step(self.bots.get(b["id"], b), m)
                except Exception:  # noqa: BLE001
                    log.exception("Robot #%s", b["id"])
                m = self.pending.pop(b["id"], None)

    # ---- un tick --------------------------------------------------------- #
    async def step(self, b: dict, m: dict):
        c = (m.get("c") or {}).get(str(b["tf"]))
        closed = self.closed.pop(b["id"], None)
        if c:
            prev = self.bucket.get(b["id"])
            self.bucket[b["id"]] = c[0]
            if prev is not None and c[0] > prev:
                closed = c[0]                    # la bougie précédente vient de se clôturer
            elif closed is not None and c[0] < closed:
                closed = None
        async with self.pool.acquire() as con:
            cyc = await con.fetchrow("SELECT * FROM hedge_cycles WHERE bot_id=$1 AND status='open'", b["id"])
            if cyc:
                await self.manage(con, b, cyc)
            elif closed is not None and b["enabled"]:
                await self.check_signal(con, b, closed)

    async def check_signal(self, con, b: dict, bucket: int):
        rows = await con.fetch("""SELECT open, high, low, close FROM candles WHERE symbol=$1 AND tf=$2
                                  AND ts < to_timestamp($3) AND (extract(epoch FROM ts)::bigint % tf) = 0
                                  ORDER BY ts DESC LIMIT 400""", b["symbol"], b["tf"], bucket)
        bars = [dict(r) for r in reversed(rows)]
        sig = rsibol_signal(bars, b["params"]) if len(bars) > 50 else None
        if not sig:
            return
        side, detail = sig
        try:
            pos = await self.sim.open(b["account_id"], b["symbol"], side, b["volume"], None, None,
                                      note=f"robot #{b['id']} : position d'origine ({detail})")
        except ValueError as e:
            log.warning("Robot #%s : signal %s non exécuté (%s)", b["id"], side, e)
            await con.execute("UPDATE hedge_bots SET last_error=$2 WHERE id=$1", b["id"], str(e))
            return
        cid = await con.fetchval("""INSERT INTO hedge_cycles(bot_id, side, signal_time, detail, origin_id, status)
                                    VALUES($1,$2,to_timestamp($3),$4,$5,'open') RETURNING id""",
                                 b["id"], side, bucket - b["tf"], detail, pos["id"])
        await con.execute("UPDATE sim_positions SET cycle_id=$2 WHERE id=$1", pos["id"], cid)
        await con.execute("UPDATE hedge_bots SET last_error=NULL WHERE id=$1", b["id"])
        log.info("Robot #%s : cycle %s ouvert (%s %s, %s)", b["id"], cid, side, b["symbol"], detail)
        self._event(b, cid, "open")

    # ---- gestion d'un cycle ---------------------------------------------- #
    async def manage(self, con, b: dict, cyc):
        p = b["params"]
        prec = await con.fetchval("SELECT pip FROM symbols WHERE symbol=$1", b["symbol"])
        pip = pip_size(b["symbol"], prec)
        mid = await self.sim.prices.get(b["symbol"], con)
        if mid is None:
            return
        o = await con.fetchrow("SELECT * FROM sim_positions WHERE id=$1", cyc["origin_id"])
        d = 1 if cyc["side"] == "buy" else -1
        h = await con.fetchrow("SELECT * FROM sim_positions WHERE id=$1", cyc["hedge_id"]) if cyc["hedge_id"] else None
        if h is not None and h["status"] != "open":          # hedge fermé hors robot (manuel, liquidation)
            await con.execute("UPDATE hedge_cycles SET hedge_id=NULL, level=$2 WHERE id=$1", cyc["id"], h["entry_price"])
            h = None
        if o["status"] != "open":                             # origine fermée hors robot : on termine le cycle
            if h is not None:
                await self.sim.close(h["id"], "cycle")
            await self.finish(con, b, cyc["id"], "position d'origine fermée hors du robot")
            return
        hedged = (cyc["hedges_tp"] + cyc["hedges_be"]) > 0 or h is not None
        exit_o = mid - o["spread"] / 2 if d == 1 else mid + o["spread"] / 2
        o_pips = d * (exit_o - o["entry_price"]) / pip

        # 2. pas encore couvert : objectif de la position d'origine
        if not hedged and o_pips >= p["tp"]:
            await self.sim.close(o["id"], "tp", price_override=o["entry_price"] + d * p["tp"] * pip)
            await self.finish(con, b, cyc["id"], "objectif atteint")
            return

        level = cyc["level"]
        if h is not None:
            exit_h = mid + h["spread"] / 2 if d == 1 else mid - h["spread"] / 2   # hedge = sens opposé
            h_pips = -d * (exit_h - h["entry_price"]) / pip
            h_mid = h["entry_price"] + d * h["spread"] / 2                         # prix moyen à l'ouverture du hedge
            if h_pips >= p["hedge_tp"]:
                # 4. hedge gagnant : fermé à +10, puis un nouveau tout de suite dans la même direction
                await self.sim.close(h["id"], "tp", price_override=h["entry_price"] - d * p["hedge_tp"] * pip)
                await con.execute("UPDATE hedge_cycles SET hedges_tp=hedges_tp+1, hedge_id=NULL WHERE id=$1", cyc["id"])
                await self.open_hedge(con, b, cyc["id"], d)
            elif d * (mid - h_mid) > 0:
                # 5. le prix repasse au-dessus (achat d'origine) / au-dessous (vente) du point d'ouverture du hedge :
                #    hedge fermé « à zéro », au prix du marché (il perd l'écart et le glissement éventuel)
                await self.sim.close(h["id"], "be")
                await con.execute("UPDATE hedge_cycles SET hedges_be=hedges_be+1, hedge_id=NULL, level=$2 WHERE id=$1",
                                  cyc["id"], h_mid)
        else:
            # 3. ouverture d'un hedge : 1re fois à -20 pips, ensuite au-delà du dernier niveau (+ rearm)
            if not hedged:
                need = o_pips <= -p["trigger"]
            else:
                need = (mid <= level - p["rearm"] * pip) if d == 1 else (mid >= level + p["rearm"] * pip)
            if need:
                await self.open_hedge(con, b, cyc["id"], d)

        # 6. fin de cycle : total (fermé + ouvert, commissions comprises) >= 0, une fois couvert au moins une fois
        cyc = await con.fetchrow("SELECT * FROM hedge_cycles WHERE id=$1", cyc["id"])
        if (cyc["hedges_tp"] + cyc["hedges_be"]) > 0 or cyc["hedge_id"]:
            total = await self.cycle_total(con, cyc["id"])
            if total >= 0:
                for r in await con.fetch("SELECT id FROM sim_positions WHERE cycle_id=$1 AND status='open'", cyc["id"]):
                    await self.sim.close(r["id"], "cycle")
                await self.finish(con, b, cyc["id"], "total du cycle revenu à zéro ou plus")

    async def open_hedge(self, con, b: dict, cid: int, d: int):
        side = "sell" if d == 1 else "buy"
        try:
            pos = await self.sim.open(b["account_id"], b["symbol"], side, b["volume"], None, None,
                                      note=f"robot #{b['id']} : hedge du cycle {cid}")
        except ValueError as e:
            log.warning("Robot #%s : hedge impossible (%s)", b["id"], e)
            await con.execute("UPDATE hedge_bots SET last_error=$2 WHERE id=$1", b["id"], f"hedge impossible : {e}")
            return
        await con.execute("UPDATE sim_positions SET cycle_id=$2 WHERE id=$1", pos["id"], cid)
        await con.execute("UPDATE hedge_cycles SET hedge_id=$2, level=$3 WHERE id=$1", cid, pos["id"],
                          pos["entry_price"] + d * (await con.fetchval("SELECT spread FROM sim_positions WHERE id=$1", pos["id"])) / 2)
        self._event(b, cid, "hedge")

    async def cycle_total(self, con, cid: int) -> float:
        total = await con.fetchval("SELECT coalesce(sum(pnl), 0) FROM sim_positions WHERE cycle_id=$1 AND status='closed'", cid)
        rows = await con.fetch("""SELECT p.*, a.commission_mode, a.commission_value FROM sim_positions p
                                  JOIN sim_accounts a ON a.id=p.account_id WHERE p.cycle_id=$1 AND p.status='open'""", cid)
        for r in rows:
            mk = await self.sim._mark(con, r)
            if mk["pnl"] is None:
                return -math.inf
            total += mk["pnl"] - r["commission"]
        return total

    async def finish(self, con, b: dict, cid: int, reason: str):
        res = await con.fetchval("SELECT coalesce(sum(pnl), 0) FROM sim_positions WHERE cycle_id=$1", cid)
        await con.execute("""UPDATE hedge_cycles SET status='closed', closed_at=now(), result=$2, close_reason=$3, hedge_id=NULL
                             WHERE id=$1""", cid, res, reason)
        log.info("Robot #%s : cycle %s terminé (%s) : %+.2f $", b["id"], cid, reason, res)
        self._event(b, cid, "close")
        if not b["enabled"]:
            await self.reload()

    def _event(self, b: dict, cid: int, what: str):
        self.notify({"type": "sim", "event": f"bot-{what}", "symbol": b["symbol"], "account_id": b["account_id"],
                     "bot_id": b["id"], "cycle_id": cid})

    # ---- lecture pour l'API ---------------------------------------------- #
    async def describe(self, con, r) -> dict:
        out = {k: r[k] for k in ("id", "name", "account_id", "symbol", "tf", "volume", "enabled", "last_error")}
        out["params"] = {**DEFAULTS, **json.loads(r["params"] or "{}")}
        out["created_at"] = int(r["created_at"].timestamp())
        cyc = await con.fetchrow("SELECT * FROM hedge_cycles WHERE bot_id=$1 AND status='open'", r["id"])
        out["cycle"] = None
        if cyc:
            n_open = await con.fetchval("SELECT count(*) FROM sim_positions WHERE cycle_id=$1 AND status='open'", cyc["id"])
            out["cycle"] = cycle_json(cyc) | {"total": await self.cycle_total(con, cyc["id"]), "open_positions": n_open}
        st = await con.fetchrow("""SELECT count(*) n, count(*) FILTER (WHERE result >= 0) wins, coalesce(sum(result), 0) total,
                                          coalesce(min(result), 0) worst, coalesce(sum(hedges_tp + hedges_be), 0) hedges
                                   FROM hedge_cycles WHERE bot_id=$1 AND status='closed'""", r["id"])
        out["stats"] = dict(st)
        return out


def cycle_json(c) -> dict:
    ts = lambda v: int(v.timestamp()) if isinstance(v, datetime) else v  # noqa: E731
    return {"id": c["id"], "side": c["side"], "status": c["status"], "detail": c["detail"], "origin_id": c["origin_id"],
            "hedge_id": c["hedge_id"], "hedges_tp": c["hedges_tp"], "hedges_be": c["hedges_be"], "level": c["level"],
            "signal_time": ts(c["signal_time"]), "opened_at": ts(c["opened_at"]), "closed_at": ts(c["closed_at"]),
            "result": c["result"], "close_reason": c["close_reason"]}


