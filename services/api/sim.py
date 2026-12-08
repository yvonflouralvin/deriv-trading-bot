"""
Trading simulé (manuel) depuis le Monitor — AUCUN ordre n'est envoyé à Deriv.

Un compte simulé a un solde, un levier, un mode de commission, un écart (spread) simulé et un seuil de liquidation.
Les positions sont ouvertes au dernier prix connu (tick enregistré par le collecteur), avec l'écart :
achat au prix + écart/2, vente au prix − écart/2. Le serveur surveille en continu (flux LISTEN "market") :
  * stop-loss / take-profit touchés -> clôture au niveau ;
  * niveau de marge (fonds propres / marge utilisée) sous le seuil de liquidation -> clôture de toutes les positions.

Ordres différés (sim_orders) : achat/vente LIMITE ou STOP à un prix donné, avec SL/TP et expiration facultatifs.
Déclenchement sur le prix d'exécution (achat sur l'ask, vente sur le bid) :
  achat limite : ask <= prix   (exécuté au meilleur des deux : min(ask, prix))
  achat stop   : ask >= prix   (exécuté à l'ask : le glissement est réel)
  vente limite : bid >= prix   (max(bid, prix))
  vente stop   : bid <= prix   (au bid)
À l'exécution, la marge est contrôlée : un ordre impossible à couvrir passe en « rejeté ».

Tailles : forex = lots de 100 000 unités (métaux : 100 onces) ; autres actifs = 1 unité par lot.
Résultats convertis en USD (devise de cotation -> USD avec la paire correspondante si disponible).
Commissions :
  * "pct"     : pourcentage du nominal, payé à l'ouverture (modèle Deriv Multipliers, ~0,024 %) ;
  * "per_lot" : montant en USD par lot ET par côté (modèle courtier ECN, ex. 3,5 $) ;
  * "none"    : aucune commission.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime

import asyncpg

log = logging.getLogger("sim")

ORDER_TYPES = {("buy", "limit"): "achat limite", ("buy", "stop"): "achat stop",
               ("sell", "limit"): "vente limite", ("sell", "stop"): "vente stop"}
CLOSE_REASONS = {"manual": "clôture manuelle", "sl": "stop-loss", "tp": "take-profit",
                 "stopout": "liquidation (marge insuffisante)", "reset": "réinitialisation du compte",
                 "be": "hedge fermé à zéro", "cycle": "fin de cycle (robot)"}


# --------------------------------------------------------------------------- #
# Caractéristiques des actifs
# --------------------------------------------------------------------------- #
def is_forex(sym: str) -> bool:
    return sym.startswith("frx") and len(sym) == 9


def lot_size(sym: str) -> float:
    if sym in ("frxXAUUSD", "frxXAGUSD", "frxXPTUSD", "frxXPDUSD"):
        return 100.0
    return 100_000.0 if is_forex(sym) else 1.0


def pip_size(sym: str, precision: float | None) -> float:
    if is_forex(sym) and not sym.startswith("frxX"):
        return 0.01 if sym.endswith("JPY") else 0.0001
    return precision or 0.01


class Prices:
    """Dernier prix connu par actif (alimenté par le flux temps réel, sinon lu en base)."""

    def __init__(self, pool: asyncpg.Pool):
        self.pool = pool
        self.last: dict[str, tuple[float, float]] = {}     # symbole -> (prix, epoch)

    def update(self, sym: str, price: float, t: float):
        self.last[sym] = (price, t)

    async def get(self, sym: str, con=None) -> float | None:
        if sym in self.last:
            return self.last[sym][0]
        c = con or await self.pool.acquire()
        try:
            r = await c.fetchrow("SELECT quote, extract(epoch FROM ts) AS t FROM ticks WHERE symbol=$1 ORDER BY ts DESC LIMIT 1", sym)
            if r is None:
                r = await c.fetchrow("""SELECT close AS quote, extract(epoch FROM ts) AS t FROM candles
                                        WHERE symbol=$1 AND tf=60 ORDER BY ts DESC LIMIT 1""", sym)
        finally:
            if con is None:
                await self.pool.release(c)
        if r is None:
            return None
        self.last[sym] = (float(r["quote"]), float(r["t"]))
        return float(r["quote"])

    async def to_usd(self, sym: str, price: float, con) -> float:
        """facteur de conversion : 1 unité de la devise de cotation de `sym` = facteur USD"""
        if not is_forex(sym):
            return 1.0
        base, quote = sym[3:6], sym[6:9]
        if quote == "USD":
            return 1.0
        if base == "USD":
            return 1.0 / price
        p = await self.get(f"frx{quote}USD", con)
        if p:
            return p
        p = await self.get(f"frxUSD{quote}", con)
        return 1.0 / p if p else 1.0


# --------------------------------------------------------------------------- #
class SimBook:
    def __init__(self, pool: asyncpg.Pool, notify):
        self.pool = pool
        self.prices = Prices(pool)
        self.notify = notify                   # callback(dict) -> diffusion aux clients WebSocket
        self.watch: set[str] = set()           # actifs avec positions ouvertes
        self.lock = asyncio.Lock()

    async def start(self):
        async with self.pool.acquire() as con:
            self.watch = {r["symbol"] for r in await con.fetch(
                "SELECT symbol FROM sim_positions WHERE status='open' UNION SELECT symbol FROM sim_orders WHERE status='pending'")}

    # ---- calculs ----------------------------------------------------------- #
    async def _precision(self, con, sym):
        return await con.fetchval("SELECT pip FROM symbols WHERE symbol=$1", sym)

    def _commission(self, acc, notional_usd: float, volume: float) -> float:
        if acc["commission_mode"] == "pct":
            return notional_usd * acc["commission_value"] / 100.0
        if acc["commission_mode"] == "per_lot":
            return volume * acc["commission_value"]
        return 0.0

    async def _mark(self, con, p) -> dict:
        """valorisation d'une position ouverte au prix de sortie actuel"""
        mid = await self.prices.get(p["symbol"], con)
        acc_spread = p["spread"]
        if mid is None:
            return {"price": None, "pnl": None}
        exit_px = mid - acc_spread / 2 if p["side"] == "buy" else mid + acc_spread / 2
        conv = await self.prices.to_usd(p["symbol"], exit_px, con)
        d = 1 if p["side"] == "buy" else -1
        gross = (exit_px - p["entry_price"]) * p["units"] * d * conv
        exit_comm = p["volume"] * p["commission_value"] if p["commission_mode"] == "per_lot" else 0.0
        return {"price": exit_px, "mid": mid, "pnl": gross - exit_comm, "gross": gross, "exit_commission": exit_comm}

    async def summary(self, con, account_id: int) -> dict | None:
        acc = await con.fetchrow("SELECT * FROM sim_accounts WHERE id=$1", account_id)
        if not acc:
            return None
        rows = await con.fetch("""SELECT p.*, a.commission_mode, a.commission_value FROM sim_positions p
                                  JOIN sim_accounts a ON a.id=p.account_id
                                  WHERE p.account_id=$1 AND p.status='open' ORDER BY p.id""", account_id)
        positions, floating, margin = [], 0.0, 0.0
        for p in rows:
            m = await self._mark(con, p)
            floating += m["pnl"] or 0.0
            margin += p["margin"]
            positions.append(_pos_json(p) | {"current_price": m["price"], "pnl": m["pnl"]})
        equity = acc["balance"] + floating
        closed = await con.fetchrow("""SELECT count(*) n, count(*) FILTER (WHERE pnl > 0) wins, coalesce(sum(pnl),0) pnl
                                       FROM sim_positions WHERE account_id=$1 AND status='closed'""", account_id)
        return {**_acc_json(acc), "equity": equity, "floating_pnl": floating, "margin_used": margin,
                "free_margin": equity - margin, "margin_level": (equity / margin * 100) if margin > 0 else None,
                "positions": positions,
                "stats": {"closed_trades": closed["n"], "win_rate": (closed["wins"] / closed["n"]) if closed["n"] else None,
                          "realized_pnl": closed["pnl"], "return_pct": (acc["balance"] / acc["initial_balance"] - 1) * 100}}

    # ---- ordres ------------------------------------------------------------ #
    async def open(self, account_id: int, symbol: str, side: str, volume: float, sl: float | None, tp: float | None,
                   fill_price: float | None = None, note: str | None = None) -> dict:
        async with self.lock, self.pool.acquire() as con, con.transaction():
            acc = await con.fetchrow("SELECT * FROM sim_accounts WHERE id=$1 FOR UPDATE", account_id)
            if not acc:
                raise ValueError("compte introuvable")
            mid = await self.prices.get(symbol, con)
            if mid is None:
                raise ValueError(f"aucun prix connu pour {symbol} (actif non suivi par le collecteur ?)")
            prec = await self._precision(con, symbol)
            spread = acc["spread_pips"] * pip_size(symbol, prec)
            price = fill_price if fill_price is not None else (mid + spread / 2 if side == "buy" else mid - spread / 2)
            if sl is not None and ((side == "buy" and sl >= price) or (side == "sell" and sl <= price)):
                raise ValueError("stop-loss du mauvais côté du prix d'entrée")
            if tp is not None and ((side == "buy" and tp <= price) or (side == "sell" and tp >= price)):
                raise ValueError("take-profit du mauvais côté du prix d'entrée")
            units = volume * lot_size(symbol)
            conv = await self.prices.to_usd(symbol, price, con)
            notional = units * price * conv
            margin = notional / acc["leverage"]
            commission = self._commission(acc, notional, volume)
            summ = await self.summary(con, account_id)
            if margin + commission > summ["free_margin"]:
                raise ValueError(f"marge insuffisante : il faut {margin + commission:.2f} $, marge libre {summ['free_margin']:.2f} $")
            pid = await con.fetchval("""
                INSERT INTO sim_positions(account_id, symbol, side, volume, units, entry_price, entry_time, sl, tp,
                                          margin, commission, spread, status)
                VALUES($1,$2,$3,$4,$5,$6,now(),$7,$8,$9,$10,$11,'open') RETURNING id""",
                account_id, symbol, side, volume, units, price, sl, tp, margin, commission, spread)
            bal = await con.fetchval("UPDATE sim_accounts SET balance = balance - $2 WHERE id=$1 RETURNING balance", account_id, commission)
            await con.execute("""INSERT INTO sim_ledger(account_id, kind, amount, balance, note, position_id)
                                 VALUES($1,'commission',$2,$3,$4,$5)""", account_id, -commission, bal,
                              note or f"ouverture {side} {volume} lot {symbol}", pid)
            self.watch.add(symbol)
            row = await con.fetchrow("SELECT * FROM sim_positions WHERE id=$1", pid)
        self.notify({"type": "sim", "event": "open", "symbol": symbol, "account_id": account_id, "position": _pos_json(row)})
        return _pos_json(row)

    async def close(self, position_id: int, reason: str = "manual", price_override: float | None = None, con=None) -> dict | None:
        own = con is None
        c = con or await self.pool.acquire()
        try:
            tr = c.transaction() if own else None
            if tr:
                await tr.start()
            try:
                p = await c.fetchrow("""SELECT p.*, a.commission_mode, a.commission_value FROM sim_positions p
                                        JOIN sim_accounts a ON a.id=p.account_id WHERE p.id=$1 AND p.status='open' FOR UPDATE OF p""",
                                     position_id)
                if not p:
                    if tr:
                        await tr.rollback()
                    return None
                m = await self._mark(c, p)
                if m["price"] is None:
                    raise ValueError("aucun prix connu pour clôturer")
                exit_px = price_override if price_override is not None else m["price"]
                conv = await self.prices.to_usd(p["symbol"], exit_px, c)
                d = 1 if p["side"] == "buy" else -1
                gross = (exit_px - p["entry_price"]) * p["units"] * d * conv
                exit_comm = m["exit_commission"]
                credit = gross - exit_comm                          # montant versé au solde à la clôture
                pnl = credit - p["commission"]                      # résultat net de la position (toutes commissions)
                await c.execute("""UPDATE sim_positions SET status='closed', exit_price=$2, exit_time=now(), pnl=$3,
                                   commission = commission + $4, close_reason=$5 WHERE id=$1""",
                                position_id, exit_px, pnl, exit_comm, reason)
                bal = await c.fetchval("UPDATE sim_accounts SET balance = balance + $2 WHERE id=$1 RETURNING balance",
                                       p["account_id"], credit)
                await c.execute("""INSERT INTO sim_ledger(account_id, kind, amount, balance, note, position_id)
                                   VALUES($1,'pnl',$2,$3,$4,$5)""", p["account_id"], credit, bal,
                                f"{CLOSE_REASONS.get(reason, reason)} {p['side']} {p['volume']} lot {p['symbol']}", position_id)
                if tr:
                    await tr.commit()
            except Exception:
                if tr:
                    await tr.rollback()
                raise
            row = await c.fetchrow("SELECT * FROM sim_positions WHERE id=$1", position_id)
            left = await c.fetchval("SELECT count(*) FROM sim_positions WHERE symbol=$1 AND status='open'", p["symbol"])
        finally:
            if own:
                await self.pool.release(c)
        if not left:
            self.watch.discard(p["symbol"])
        out = _pos_json(row)
        self.notify({"type": "sim", "event": "close", "symbol": p["symbol"], "account_id": p["account_id"], "position": out})
        return out

    async def modify(self, position_id: int, sl: float | None, tp: float | None) -> dict:
        async with self.pool.acquire() as con:
            p = await con.fetchrow("SELECT * FROM sim_positions WHERE id=$1 AND status='open'", position_id)
            if not p:
                raise ValueError("position introuvable ou déjà clôturée")
            mid = await self.prices.get(p["symbol"], con) or p["entry_price"]
            if sl is not None and ((p["side"] == "buy" and sl >= mid) or (p["side"] == "sell" and sl <= mid)):
                raise ValueError("stop-loss du mauvais côté du prix actuel")
            if tp is not None and ((p["side"] == "buy" and tp <= mid) or (p["side"] == "sell" and tp >= mid)):
                raise ValueError("take-profit du mauvais côté du prix actuel")
            row = await con.fetchrow("UPDATE sim_positions SET sl=$2, tp=$3 WHERE id=$1 RETURNING *", position_id, sl, tp)
        self.notify({"type": "sim", "event": "modify", "symbol": row["symbol"], "account_id": row["account_id"], "position": _pos_json(row)})
        return _pos_json(row)

    # ---- ordres différés ------------------------------------------------------ #
    async def _quotes(self, con, account_id: int, symbol: str):
        acc = await con.fetchrow("SELECT * FROM sim_accounts WHERE id=$1", account_id)
        if not acc:
            raise ValueError("compte introuvable")
        mid = await self.prices.get(symbol, con)
        if mid is None:
            raise ValueError(f"aucun prix connu pour {symbol} (actif non suivi par le collecteur ?)")
        spread = acc["spread_pips"] * pip_size(symbol, await self._precision(con, symbol))
        return acc, mid - spread / 2, mid + spread / 2

    @staticmethod
    def _check_levels(side: str, otype: str, price: float, bid: float, ask: float, sl, tp):
        name = ORDER_TYPES[(side, otype)]
        ref = ask if side == "buy" else bid
        if otype == "limit" and ((side == "buy" and price >= ref) or (side == "sell" and price <= ref)):
            raise ValueError(f"{name} : le prix doit être {'sous' if side == 'buy' else 'au-dessus de'} "
                             f"{'l’ask' if side == 'buy' else 'le bid'} actuel ({ref:.5g}) — sinon utilisez un ordre au marché")
        if otype == "stop" and ((side == "buy" and price <= ref) or (side == "sell" and price >= ref)):
            raise ValueError(f"{name} : le prix doit être {'au-dessus de' if side == 'buy' else 'sous'} "
                             f"{'l’ask' if side == 'buy' else 'le bid'} actuel ({ref:.5g})")
        if sl is not None and ((side == "buy" and sl >= price) or (side == "sell" and sl <= price)):
            raise ValueError("stop-loss du mauvais côté du prix de l'ordre")
        if tp is not None and ((side == "buy" and tp <= price) or (side == "sell" and tp >= price)):
            raise ValueError("take-profit du mauvais côté du prix de l'ordre")

    async def place(self, account_id: int, symbol: str, side: str, otype: str, price: float, volume: float,
                    sl: float | None, tp: float | None, expires_minutes: int | None) -> dict:
        async with self.pool.acquire() as con:
            acc, bid, ask = await self._quotes(con, account_id, symbol)
            self._check_levels(side, otype, price, bid, ask, sl, tp)
            row = await con.fetchrow("""
                INSERT INTO sim_orders(account_id, symbol, side, type, price, volume, sl, tp, expires_at)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $9::int IS NULL THEN NULL ELSE now() + make_interval(mins => $9::int) END)
                RETURNING *""", account_id, symbol, side, otype, price, volume, sl, tp, expires_minutes)
        self.watch.add(symbol)
        self.notify({"type": "sim", "event": "order", "symbol": symbol, "account_id": account_id, "order": _order_json(row)})
        return _order_json(row)

    async def modify_order(self, order_id: int, price: float, sl: float | None, tp: float | None) -> dict:
        async with self.pool.acquire() as con:
            o = await con.fetchrow("SELECT * FROM sim_orders WHERE id=$1 AND status='pending'", order_id)
            if not o:
                raise ValueError("ordre introuvable ou déjà exécuté / annulé")
            _, bid, ask = await self._quotes(con, o["account_id"], o["symbol"])
            self._check_levels(o["side"], o["type"], price, bid, ask, sl, tp)
            row = await con.fetchrow("UPDATE sim_orders SET price=$2, sl=$3, tp=$4 WHERE id=$1 AND status='pending' RETURNING *",
                                     order_id, price, sl, tp)
        self.notify({"type": "sim", "event": "order", "symbol": row["symbol"], "account_id": row["account_id"], "order": _order_json(row)})
        return _order_json(row)

    async def cancel_order(self, order_id: int, status: str = "cancelled", reason: str = "annulé") -> dict | None:
        async with self.pool.acquire() as con:
            row = await con.fetchrow("""UPDATE sim_orders SET status=$2, closed_at=now(), reason=$3
                                        WHERE id=$1 AND status='pending' RETURNING *""", order_id, status, reason)
        if row:
            self.notify({"type": "sim", "event": "order", "symbol": row["symbol"], "account_id": row["account_id"], "order": _order_json(row)})
        return _order_json(row) if row else None

    async def _trigger_orders(self, con, sym: str, mid: float):
        orders = await con.fetch("""SELECT o.*, a.spread_pips FROM sim_orders o JOIN sim_accounts a ON a.id=o.account_id
                                    WHERE o.symbol=$1 AND o.status='pending' ORDER BY o.id""", sym)
        if not orders:
            return
        prec = await self._precision(con, sym)
        for o in orders:
            spread = o["spread_pips"] * pip_size(sym, prec)
            bid, ask = mid - spread / 2, mid + spread / 2
            side, t, px = o["side"], o["type"], o["price"]
            fill = None
            if side == "buy" and t == "limit" and ask <= px:
                fill = min(ask, px)
            elif side == "buy" and t == "stop" and ask >= px:
                fill = ask
            elif side == "sell" and t == "limit" and bid >= px:
                fill = max(bid, px)
            elif side == "sell" and t == "stop" and bid <= px:
                fill = bid
            if fill is None:
                continue
            # verrou : un seul déclenchement même si plusieurs ticks arrivent en même temps
            claimed = await con.fetchval("UPDATE sim_orders SET status='filling' WHERE id=$1 AND status='pending' RETURNING id", o["id"])
            if not claimed:
                continue
            name = ORDER_TYPES[(side, t)]
            try:
                pos = await self.open(o["account_id"], sym, side, o["volume"], o["sl"], o["tp"], fill_price=fill,
                                      note=f"{name} n°{o['id']} exécuté : {side} {o['volume']} lot {sym}")
                await con.execute("""UPDATE sim_orders SET status='filled', closed_at=now(), fill_price=$2, position_id=$3,
                                     reason='exécuté' WHERE id=$1""", o["id"], fill, pos["id"])
            except Exception as e:  # noqa: BLE001 — marge insuffisante ou erreur inattendue : l'ordre ne reste jamais bloqué
                if not isinstance(e, ValueError):
                    log.exception("Exécution de l'ordre différé %s", o["id"])
                await con.execute("UPDATE sim_orders SET status='rejected', closed_at=now(), reason=$2 WHERE id=$1", o["id"], str(e)[:200])
            row = await con.fetchrow("SELECT * FROM sim_orders WHERE id=$1", o["id"])
            self.notify({"type": "sim", "event": "order", "symbol": sym, "account_id": o["account_id"], "order": _order_json(row)})

    async def expire_loop(self):
        while True:
            try:
                async with self.pool.acquire() as con:
                    ids = [r["id"] for r in await con.fetch(
                        "SELECT id FROM sim_orders WHERE status='pending' AND expires_at IS NOT NULL AND expires_at <= now()")]
                for i in ids:
                    await self.cancel_order(i, "expired", "expiré")
            except Exception:  # noqa: BLE001
                log.exception("Expiration des ordres différés")
            await asyncio.sleep(20)

    async def reset(self, account_id: int, balance: float):
        async with self.pool.acquire() as con:
            ids = [r["id"] for r in await con.fetch("SELECT id FROM sim_positions WHERE account_id=$1 AND status='open'", account_id)]
        for pid in ids:
            await self.close(pid, "reset")
        async with self.pool.acquire() as con:
            oids = [r["id"] for r in await con.fetch("SELECT id FROM sim_orders WHERE account_id=$1 AND status='pending'", account_id)]
        for oid in oids:
            await self.cancel_order(oid, "cancelled", "réinitialisation du compte")
        async with self.pool.acquire() as con:
            await con.execute("UPDATE sim_accounts SET balance=$2, initial_balance=$2 WHERE id=$1", account_id, balance)
            await con.execute("INSERT INTO sim_ledger(account_id, kind, amount, balance, note) VALUES($1,'reset',$2,$2,'réinitialisation')",
                              account_id, balance)

    # ---- surveillance temps réel -------------------------------------------- #
    def on_tick(self, sym: str, price: float, t: float):
        self.prices.update(sym, price, t)
        if sym in self.watch:
            asyncio.create_task(self._check(sym))

    async def _check(self, sym: str):
        try:
            async with self.pool.acquire() as con:
                mid = self.prices.last[sym][0]
                await self._trigger_orders(con, sym, mid)
                rows = await con.fetch("SELECT * FROM sim_positions WHERE symbol=$1 AND status='open'", sym)
                for p in rows:
                    exit_px = mid - p["spread"] / 2 if p["side"] == "buy" else mid + p["spread"] / 2
                    if p["sl"] is not None and ((p["side"] == "buy" and exit_px <= p["sl"]) or (p["side"] == "sell" and exit_px >= p["sl"])):
                        await self.close(p["id"], "sl", price_override=p["sl"])
                    elif p["tp"] is not None and ((p["side"] == "buy" and exit_px >= p["tp"]) or (p["side"] == "sell" and exit_px <= p["tp"])):
                        await self.close(p["id"], "tp", price_override=p["tp"])
                # liquidation : comptes ayant une position sur cet actif
                for acc_id in {p["account_id"] for p in rows}:
                    s = await self.summary(con, acc_id)
                    if s and s["margin_level"] is not None and s["margin_level"] < s["stop_out_level"]:
                        log.warning("Compte simulé %s : niveau de marge %.0f %% -> liquidation", acc_id, s["margin_level"])
                        for pos in s["positions"]:
                            await self.close(pos["id"], "stopout")
        except Exception:  # noqa: BLE001
            log.exception("Surveillance des positions simulées (%s)", sym)


def _ts(v):
    return int(v.timestamp()) if isinstance(v, datetime) else v


def _acc_json(a) -> dict:
    return {k: _ts(a[k]) for k in ("id", "name", "currency", "balance", "initial_balance", "leverage", "commission_mode",
                                    "commission_value", "spread_pips", "stop_out_level", "created_at")}


def _order_json(o) -> dict:
    keys = ("id", "account_id", "symbol", "side", "type", "price", "volume", "sl", "tp", "status", "created_at", "expires_at",
            "closed_at", "fill_price", "position_id", "reason")
    out = {k: _ts(o[k]) for k in keys}
    out["label"] = ORDER_TYPES.get((o["side"], o["type"]))
    return out


def _pos_json(p) -> dict:
    keys = ("id", "account_id", "symbol", "side", "volume", "units", "entry_price", "entry_time", "sl", "tp", "margin",
            "commission", "status", "exit_price", "exit_time", "pnl", "close_reason")
    out = {k: _ts(p[k]) for k in keys}
    out["close_reason_label"] = CLOSE_REASONS.get(p["close_reason"]) if p["close_reason"] else None
    return out
