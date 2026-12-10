"""
API de la plateforme (FastAPI) — fait le lien entre la base et le Monitor.

REST (préfixe /api) :
  GET    /health                      état (sans authentification)
  GET    /status                      état du collecteur
  GET    /timeframes                  unités de temps disponibles
  GET    /symbols?q=&limit=           catalogue des actifs Deriv
  GET    /watchlist                   actifs suivis (+ dernier prix)
  POST   /watchlist                   {symbol, backfill_days?}
  PATCH  /watchlist/{symbol}          {enabled?, backfill_days?}
  DELETE /watchlist/{symbol}
  GET    /candles?symbol&tf&limit&before
  GET    /drawings/{symbol}           dessins du Monitor
  POST/GET /bt-sessions, GET/PATCH/DELETE /bt-sessions/{id}   séances du backtest graphique
  PUT    /drawings/{symbol}
  GET    /ai/predictions?symbol&tf&<réglages>&start&end   IA calculée par le moteur (crée la configuration)
  GET    /ai/models                   configurations IA du moteur
  POST   /ai/scans                    {symbol, tf, params} : explorer les réglages (horizon × bougies en entrée)
  GET    /ai/scans?symbol&tf          explorations récentes ; GET /ai/scans/{id} : résultat

WebSocket /api/ws : le client envoie {"action":"subscribe","symbol":"R_100","tf":60}
et reçoit {"type":"candle",...} et {"type":"tick",...} en direct.

Authentification optionnelle : si API_TOKEN est défini, chaque appel doit
porter "Authorization: Bearer <token>" (ou ?token=<token> pour le WebSocket).
"""

import asyncio
import json
import logging
import os
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path

import asyncpg
from fastapi import Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from typing import Literal

from pydantic import BaseModel, Field

from sim import SimBook
import ai_params

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"),
                    format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s")
log = logging.getLogger("api")

DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://trading:trading@db:5432/trading")
API_TOKEN = os.getenv("API_TOKEN", "")
SCHEMA_FILE = Path(os.getenv("SCHEMA_FILE", Path(__file__).with_name("schema.sql")))
TIMEFRAMES = [int(x) for x in os.getenv("TIMEFRAMES", "60,300,900,3600,14400,86400").split(",")]
TF_LABELS = {60: "1m", 120: "2m", 180: "3m", 300: "5m", 600: "10m", 900: "15m", 1800: "30m",
             3600: "1h", 7200: "2h", 14400: "4h", 28800: "8h", 86400: "1D"}


# --------------------------------------------------------------------------- #
# Diffusion temps réel : LISTEN "market" -> clients WebSocket abonnés
# --------------------------------------------------------------------------- #
class Hub:
    def __init__(self):
        self.clients: dict[WebSocket, dict] = {}   # ws -> {"symbol", "tf"}
        self.conn: asyncpg.Connection | None = None

    async def start(self):
        self.conn = await asyncpg.connect(DATABASE_URL)
        await self.conn.add_listener("market", self._on_notify)
        await self.conn.add_listener("engine", self._on_engine)

    async def stop(self):
        if self.conn:
            await self.conn.close()

    def _on_notify(self, _conn, _pid, _channel, payload: str):
        if not self.clients and sim is None:
            return
        try:
            m = json.loads(payload)
        except ValueError:
            return
        if sim is not None:
            sim.on_tick(m["s"], m["q"], m["e"])
        for ws, sub in list(self.clients.items()):
            if sub.get("symbol") != m["s"]:
                continue
            msgs = [{"type": "tick", "symbol": m["s"], "time": m["e"], "price": m["q"]}]
            c = m["c"].get(str(sub.get("tf")))
            if c:
                msgs.append({"type": "candle", "symbol": m["s"], "tf": sub["tf"],
                             "candle": {"time": c[0], "open": c[1], "high": c[2], "low": c[3], "close": c[4],
                                        "volume": c[5] if len(c) > 5 else None}})
            for msg in msgs:
                asyncio.create_task(self._send(ws, msg))

    def _on_engine(self, _conn, _pid, _channel, payload: str):
        try:
            ev = json.loads(payload)
        except ValueError:
            return
        for ws, sub in list(self.clients.items()):
            if sub.get("symbol") == ev.get("symbol"):
                asyncio.create_task(self._send(ws, ev))

    def broadcast_symbol(self, ev: dict):
        for ws, sub in list(self.clients.items()):
            if sub.get("symbol") == ev.get("symbol") or ev.get("type") == "sim":
                asyncio.create_task(self._send(ws, ev))

    async def _send(self, ws: WebSocket, msg: dict):
        try:
            await ws.send_json(msg)
        except Exception:  # noqa: BLE001
            self.clients.pop(ws, None)


hub = Hub()
pool: asyncpg.Pool
sim: SimBook | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global pool, sim
    delay = 2
    while True:
        try:
            pool = await asyncpg.create_pool(DATABASE_URL, min_size=1, max_size=10)
            break
        except (OSError, asyncpg.PostgresError) as e:
            log.warning("Base indisponible (%s), nouvel essai dans %ds", e, delay)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)
    async with pool.acquire() as con:
        await con.execute("SELECT pg_advisory_lock(424242)")
        try:
            await con.execute(SCHEMA_FILE.read_text())
        finally:
            await con.execute("SELECT pg_advisory_unlock(424242)")
    sim = SimBook(pool, hub.broadcast_symbol)
    await sim.start()
    expirer = asyncio.create_task(sim.expire_loop())
    await hub.start()
    log.info("API prête")
    yield
    expirer.cancel()
    await hub.stop()
    await pool.close()


app = FastAPI(title="Trading platform API", lifespan=lifespan, docs_url="/api/docs",
              openapi_url="/api/openapi.json")
app.add_middleware(CORSMiddleware, allow_origins=os.getenv("CORS_ORIGINS", "*").split(","),
                   allow_methods=["*"], allow_headers=["*"])


def _token_ok(value: str | None) -> bool:
    return not API_TOKEN or (value is not None and secrets.compare_digest(value, API_TOKEN))


def auth(request: Request):
    header = request.headers.get("authorization", "")
    token = header[7:] if header.lower().startswith("bearer ") else None
    if not _token_ok(token):
        raise HTTPException(401, "Token invalide ou manquant")


# --------------------------------------------------------------------------- #
# Routes
# --------------------------------------------------------------------------- #
@app.get("/api/health")
async def health():
    async with pool.acquire() as con:
        await con.fetchval("SELECT 1")
    return {"ok": True, "auth_required": bool(API_TOKEN)}


@app.get("/api/status", dependencies=[Depends(auth)])
async def status():
    async with pool.acquire() as con:
        rows = await con.fetch(
            "SELECT name, last_seen, info, extract(epoch FROM now() - last_seen) AS age FROM service_status")
    return {r["name"]: {"last_seen": r["last_seen"].isoformat(), "age_s": int(r["age"]),
                        "alive": r["age"] < 60, **json.loads(r["info"])} for r in rows}


@app.get("/api/timeframes", dependencies=[Depends(auth)])
async def timeframes():
    return [{"tf": tf, "label": TF_LABELS.get(tf, f"{tf}s")} for tf in TIMEFRAMES]


@app.get("/api/symbols", dependencies=[Depends(auth)])
async def symbols(q: str = "", limit: int = Query(50, le=500)):
    async with pool.acquire() as con:
        rows = await con.fetch("""
            SELECT s.symbol, s.display_name, s.market_display, s.submarket_display, s.exchange_open,
                   (w.symbol IS NOT NULL) AS watched
            FROM symbols s LEFT JOIN watchlist w USING (symbol)
            WHERE $1 = '' OR s.symbol ILIKE '%' || $1 || '%' OR s.display_name ILIKE '%' || $1 || '%'
            ORDER BY s.market_display, s.display_name LIMIT $2""", q.strip(), limit)
    return [dict(r) for r in rows]


@app.get("/api/watchlist", dependencies=[Depends(auth)])
async def get_watchlist():
    async with pool.acquire() as con:
        rows = await con.fetch("""
            SELECT w.symbol, w.enabled, w.backfill_days, coalesce(s.display_name, w.symbol) AS display_name,
                   s.market_display, lt.quote AS last_price, extract(epoch FROM lt.ts)::bigint AS last_time
            FROM watchlist w
            LEFT JOIN symbols s USING (symbol)
            LEFT JOIN LATERAL (SELECT quote, ts FROM ticks t WHERE t.symbol = w.symbol
                               ORDER BY ts DESC LIMIT 1) lt ON true
            ORDER BY w.created_at""")
    return [dict(r) for r in rows]


class WatchIn(BaseModel):
    symbol: str = Field(min_length=1, max_length=40)
    backfill_days: int = Field(7, ge=1, le=365)


class WatchPatch(BaseModel):
    enabled: bool | None = None
    backfill_days: int | None = Field(None, ge=1, le=365)


@app.post("/api/watchlist", dependencies=[Depends(auth)], status_code=201)
async def add_watch(body: WatchIn):
    async with pool.acquire() as con:
        await con.execute("""
            INSERT INTO watchlist(symbol, backfill_days) VALUES($1, $2)
            ON CONFLICT (symbol) DO UPDATE SET enabled = true, backfill_days = EXCLUDED.backfill_days""",
            body.symbol.strip(), body.backfill_days)
    return {"ok": True}


@app.patch("/api/watchlist/{symbol}", dependencies=[Depends(auth)])
async def patch_watch(symbol: str, body: WatchPatch):
    async with pool.acquire() as con:
        res = await con.execute("""
            UPDATE watchlist SET enabled = coalesce($2, enabled),
                                 backfill_days = coalesce($3, backfill_days)
            WHERE symbol = $1""", symbol, body.enabled, body.backfill_days)
    if res.endswith(" 0"):
        raise HTTPException(404, "Actif absent de la watchlist")
    return {"ok": True}


@app.delete("/api/watchlist/{symbol}", dependencies=[Depends(auth)])
async def delete_watch(symbol: str):
    async with pool.acquire() as con:
        await con.execute("DELETE FROM watchlist WHERE symbol = $1", symbol)
    return {"ok": True}


@app.get("/api/candles", dependencies=[Depends(auth)])
async def candles(symbol: str, tf: int = 60, limit: int = Query(1000, ge=1, le=5000),
                  before: int | None = None):
    async with pool.acquire() as con:
        rows = await con.fetch("""
            SELECT extract(epoch FROM ts)::bigint AS time, open, high, low, close, volume FROM candles
            WHERE symbol = $1 AND tf = $2 AND ($3::bigint IS NULL OR ts < to_timestamp($3))
              AND (extract(epoch FROM ts)::bigint % tf) = 0   -- bougies alignées uniquement
            ORDER BY ts DESC LIMIT $4""", symbol, tf, before, limit)
    return [dict(r) for r in reversed(rows)]


# --------------------------------------------------------------------------- #
# Calendrier économique (collecté par le collecteur, voir services/collector/news.py)
# --------------------------------------------------------------------------- #
INDEX_CCY = {"OTC_SPC": ["USD"], "OTC_NDX": ["USD"], "OTC_DJI": ["USD"], "OTC_FCHI": ["EUR"], "OTC_GDAXI": ["EUR"],
             "OTC_AEX": ["EUR"], "OTC_SX5E": ["EUR"], "OTC_FTSE": ["GBP"], "OTC_N225": ["JPY"], "OTC_AS51": ["AUD"],
             "OTC_HSI": ["CNY"], "OTC_SSMI": ["CHF"], "DXY": ["USD"]}
IMPACT_RANK = {"holiday": 0, "low": 1, "medium": 2, "high": 3}


def symbol_currencies(symbol: str) -> list[str]:
    """devises dont les annonces font bouger l'actif (paire forex : ses deux devises ; indice : son pays)"""
    if symbol.startswith("frx") and len(symbol) == 9:
        return [symbol[3:6], symbol[6:9]]
    if symbol.startswith("cry") and symbol.endswith("USD"):
        return ["USD"]
    return INDEX_CCY.get(symbol, [])


# --------------------------------------------------------------------------- #
# IA « direction du marché » calculée par le moteur (services/engine/ai)
# --------------------------------------------------------------------------- #
AI_MAX_MODELS = int(os.getenv("AI_MAX_MODELS", "30"))


def _ai_model(r) -> dict:
    params = r["params"] if isinstance(r["params"], dict) else json.loads(r["params"])
    return {"id": r["id"], "symbol": r["symbol"], "tf": r["tf"], "params": params,
            "model": ai_params.MODEL_NAMES[params.get("model", 1)], "enabled": r["enabled"], "status": r["status"],
            "error": r["error"], "last_requested": r["last_requested"].timestamp(),
            "last_trained": r["last_trained"].timestamp() if r["last_trained"] else None}


@app.get("/api/ai/predictions", dependencies=[Depends(auth)])
async def ai_predictions(request: Request, symbol: str, tf: int, start: int | None = None, end: int | None = None):
    """Probabilités de hausse calculées par le moteur pour ces réglages (options : mtf=1 multi-UT, task=1 fourchette
    de prix, qui ajoute les prix des quantiles 10 / 25 / 50 / 75 / 90 %). Si la configuration n'existe pas encore,
    elle est créée (le moteur la calcule dans la foulée : statut « pending » puis « training » puis « ready »)."""
    q = ai_params.normalize(dict(request.query_params))
    key = f"{symbol}|{tf}|{json.dumps(q, sort_keys=True)}"
    async with pool.acquire() as con, con.transaction():
        row = await con.fetchrow("SELECT id, symbol, tf, params, enabled, status, error, last_requested, last_trained FROM ai_models WHERE key=$1", key)
        if row is None or not row["enabled"]:
            # verrou : deux demandes simultanées ne peuvent pas dépasser ensemble la limite de configurations
            await con.execute("SELECT pg_advisory_xact_lock(424243)")
            active = await con.fetchval("SELECT count(*) FROM ai_models WHERE enabled")
            if active >= AI_MAX_MODELS:
                # limite atteinte : on met en pause les configurations consultées le moins récemment (pas dans la
                # dernière demi-heure) ; elles reprennent dès qu'on les réaffiche
                freed = await con.fetch("""UPDATE ai_models SET enabled = false WHERE id IN (
                        SELECT id FROM ai_models WHERE enabled AND last_requested < now() - interval '30 minutes'
                        ORDER BY last_requested LIMIT $1) RETURNING id""", active - AI_MAX_MODELS + 1)
                if len(freed) < active - AI_MAX_MODELS + 1:
                    return {"id": None, "status": "refused", "predictions": [], "params": q,
                            "error": f"trop de configurations IA affichées en même temps ({AI_MAX_MODELS} au maximum) : "
                                     "retirez des indicateurs IA ou réutilisez les mêmes réglages"}
            if row is None:
                if not await con.fetchval("SELECT EXISTS (SELECT 1 FROM candles WHERE symbol=$1 AND tf=$2)", symbol, tf):
                    raise HTTPException(404, f"aucune bougie pour {symbol} en {tf} s")
                row = await con.fetchrow("""INSERT INTO ai_models(symbol, tf, params, key) VALUES($1, $2, $3, $4)
                    ON CONFLICT (key) DO UPDATE SET last_requested = now(), enabled = true
                    RETURNING id, symbol, tf, params, enabled, status, error, last_requested, last_trained""",
                                         symbol, tf, json.dumps(q), key)
            else:
                row = await con.fetchrow("""UPDATE ai_models SET enabled = true, last_requested = now() WHERE id=$1
                    RETURNING id, symbol, tf, params, enabled, status, error, last_requested, last_trained""",
                                         row["id"])
        elif time.time() - row["last_requested"].timestamp() > 600:
            await con.execute("UPDATE ai_models SET last_requested = now() WHERE id=$1", row["id"])
        preds = await con.fetch("""
            SELECT extract(epoch FROM ts)::bigint AS t, prob, q FROM ai_predictions
            WHERE model_id=$1 AND ($2::bigint IS NULL OR ts >= to_timestamp($2)) AND ($3::bigint IS NULL OR ts <= to_timestamp($3))
            ORDER BY ts DESC LIMIT 50000""", row["id"], start, end)
    out = _ai_model(row)
    # [t, probabilité de hausse] ; fourchette : [t, probabilité, [prix 10 %, 25 %, 50 %, 75 %, 90 %]]
    out["predictions"] = [[p["t"], round(p["prob"], 5)] + ([[float(x) for x in p["q"]]] if p["q"] else [])
                          for p in reversed(preds)]
    return out


class AiScanIn(BaseModel):
    symbol: str
    tf: int
    params: dict = Field(default_factory=dict)


def _ai_scan(r) -> dict:
    res = r["result"]
    return {"id": r["id"], "symbol": r["symbol"], "tf": r["tf"],
            "params": r["params"] if isinstance(r["params"], dict) else json.loads(r["params"]),
            "status": r["status"], "progress": r["progress"], "error": r["error"],
            "created_at": r["created_at"].timestamp(),
            "finished_at": r["finished_at"].timestamp() if r["finished_at"] else None,
            "result": (res if isinstance(res, dict) else json.loads(res)) if res else None}


@app.post("/api/ai/scans", dependencies=[Depends(auth)])
async def ai_scan_create(body: AiScanIn):
    """Demande au moteur d'explorer les réglages h × n pour cette paire / UT (les autres réglages restent ceux donnés).
    Une exploration identique en cours, ou terminée depuis moins de 24 h, est renvoyée au lieu d'en relancer une."""
    q = ai_params.normalize(body.params)
    q.pop("h", None); q.pop("n", None)
    key = f"{body.symbol}|{body.tf}|{json.dumps(q, sort_keys=True)}"
    async with pool.acquire() as con, con.transaction():
        await con.execute("SELECT pg_advisory_xact_lock(424244)")
        row = await con.fetchrow("""SELECT * FROM ai_scans WHERE key=$1 AND (status IN ('pending', 'running')
                                    OR (status='done' AND finished_at > now() - interval '24 hours'))
                                    ORDER BY id DESC LIMIT 1""", key)
        if row is None:
            if await con.fetchval("SELECT count(*) FROM ai_scans WHERE status IN ('pending', 'running')") >= 5:
                raise HTTPException(429, "déjà 5 explorations en attente sur le serveur : réessayez plus tard")
            if not await con.fetchval("SELECT EXISTS (SELECT 1 FROM candles WHERE symbol=$1 AND tf=$2)", body.symbol, body.tf):
                raise HTTPException(404, f"aucune bougie pour {body.symbol} en {body.tf} s")
            row = await con.fetchrow("INSERT INTO ai_scans(symbol, tf, params, key) VALUES($1, $2, $3, $4) RETURNING *",
                                     body.symbol, body.tf, json.dumps(q), key)
    return _ai_scan(row)


@app.get("/api/ai/scans", dependencies=[Depends(auth)])
async def ai_scan_list(symbol: str | None = None, tf: int | None = None):
    async with pool.acquire() as con:
        rows = await con.fetch("""SELECT * FROM ai_scans WHERE ($1::text IS NULL OR symbol=$1) AND ($2::int IS NULL OR tf=$2)
                                  ORDER BY id DESC LIMIT 50""", symbol, tf)
    return [_ai_scan(r) for r in rows]


@app.get("/api/ai/scans/{sid}", dependencies=[Depends(auth)])
async def ai_scan_get(sid: int):
    async with pool.acquire() as con:
        row = await con.fetchrow("SELECT * FROM ai_scans WHERE id=$1", sid)
    if row is None:
        raise HTTPException(404, "exploration inconnue")
    return _ai_scan(row)


@app.get("/api/ai/models", dependencies=[Depends(auth)])
async def ai_models():
    async with pool.acquire() as con:
        rows = await con.fetch("""SELECT m.id, m.symbol, m.tf, m.params, m.enabled, m.status, m.error, m.last_requested,
                                         m.last_trained, (SELECT count(*) FROM ai_predictions p WHERE p.model_id = m.id) AS n
                                  FROM ai_models m ORDER BY m.enabled DESC, m.last_requested DESC LIMIT 200""")
    return [{**_ai_model(r), "predictions": r["n"]} for r in rows]


@app.get("/api/news", dependencies=[Depends(auth)])
async def news(symbol: str | None = None, currencies: str | None = None, impact: Literal["low", "medium", "high"] = "low",
               start: int | None = None, end: int | None = None, limit: int = Query(500, ge=1, le=5000)):
    """Annonces économiques. Devises : `currencies` (ex. EUR,USD), sinon celles de `symbol`, sinon toutes.
    `impact` : impact minimum. Par défaut, de 7 jours avant à 8 jours après maintenant."""
    cur = [c.strip().upper() for c in currencies.split(",") if c.strip()] if currencies else (symbol_currencies(symbol) if symbol else None)
    now = int(time.time())
    start = start if start is not None else now - 7 * 86400
    end = end if end is not None else now + 8 * 86400
    levels = [k for k, v in IMPACT_RANK.items() if v >= IMPACT_RANK[impact] and k != "holiday"]
    async with pool.acquire() as con:
        rows = await con.fetch("""
            SELECT id, extract(epoch FROM ts)::bigint AS time, currency, title, impact, forecast, previous, actual
            FROM economic_events
            WHERE ts BETWEEN to_timestamp($1) AND to_timestamp($2) AND impact = ANY($3::text[])
              AND ($4::text[] IS NULL OR currency = ANY($4::text[]))
            ORDER BY ts, currency, title LIMIT $5""", start, end, levels, cur, limit)
        last = await con.fetchval("SELECT extract(epoch FROM max(updated_at))::bigint FROM economic_events")
    return {"currencies": cur, "updated_at": last, "events": [dict(r) for r in rows]}


@app.get("/api/drawings/{symbol}", dependencies=[Depends(auth)])
async def get_drawings(symbol: str):
    async with pool.acquire() as con:
        data = await con.fetchval("SELECT data FROM drawings WHERE symbol = $1", symbol)
    return json.loads(data) if data else []


@app.put("/api/drawings/{symbol}", dependencies=[Depends(auth)])
async def put_drawings(symbol: str, request: Request):
    body = await request.body()
    if len(body) > 2_000_000:
        raise HTTPException(413, "Trop de dessins")
    try:
        data = json.loads(body or b"[]")
    except ValueError:
        raise HTTPException(400, "JSON invalide") from None
    async with pool.acquire() as con:
        await con.execute("""
            INSERT INTO drawings(symbol, data, updated_at) VALUES($1, $2, now())
            ON CONFLICT (symbol) DO UPDATE SET data = EXCLUDED.data, updated_at = now()""",
            symbol, json.dumps(data))
    return {"ok": True}


# --------------------------------------------------------------------------- #
# Séances du backtest graphique (Monitor) : réglages + bilan + trades enregistrés
# --------------------------------------------------------------------------- #
class BtSessionIn(BaseModel):
    name: str = Field("", max_length=200)
    symbol: str = Field(..., max_length=64)
    tf: int = Field(..., ge=1)
    tool: str = Field(..., max_length=64)
    period_from: str | None = Field(None, max_length=10)
    period_to: str | None = Field(None, max_length=10)
    settings: dict
    summary: dict
    trades: list = Field(default_factory=list, max_length=50_000)


class BtSessionPatch(BaseModel):
    name: str | None = Field(None, max_length=200)
    summary: dict | None = None
    trades: list | None = Field(None, max_length=50_000)


def _day(v: str | None):
    from datetime import date
    try:
        return date.fromisoformat(v) if v else None
    except ValueError:
        raise HTTPException(400, f"Date invalide : {v}") from None


def _bt_session_out(r, with_trades: bool) -> dict:
    out = {"id": r["id"], "created_at": r["created_at"].isoformat(), "updated_at": r["updated_at"].isoformat(),
           "name": r["name"], "symbol": r["symbol"], "tf": r["tf"], "tool": r["tool"],
           "period_from": r["period_from"].isoformat() if r["period_from"] else None,
           "period_to": r["period_to"].isoformat() if r["period_to"] else None,
           "settings": json.loads(r["settings"]), "summary": json.loads(r["summary"])}
    if with_trades:
        out["trades"] = json.loads(r["trades"])
    return out


@app.post("/api/bt-sessions", dependencies=[Depends(auth)], status_code=201)
async def create_bt_session(body: BtSessionIn):
    async with pool.acquire() as con:
        r = await con.fetchrow("""
            INSERT INTO bt_sessions(name, symbol, tf, tool, period_from, period_to, settings, summary, trades)
            VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *""",
            body.name, body.symbol, body.tf, body.tool, _day(body.period_from), _day(body.period_to),
            json.dumps(body.settings), json.dumps(body.summary), json.dumps(body.trades))
    return _bt_session_out(r, False)


@app.get("/api/bt-sessions", dependencies=[Depends(auth)])
async def list_bt_sessions(symbol: str | None = None, limit: int = Query(100, ge=1, le=500)):
    async with pool.acquire() as con:
        rows = await con.fetch("""
            SELECT id, created_at, updated_at, name, symbol, tf, tool, period_from, period_to, settings, summary
            FROM bt_sessions WHERE deleted_at IS NULL AND ($1::text IS NULL OR symbol = $1)
            ORDER BY created_at DESC LIMIT $2""", symbol, limit)
    return [_bt_session_out(r, False) for r in rows]


@app.get("/api/bt-sessions/{sid}", dependencies=[Depends(auth)])
async def get_bt_session(sid: int):
    async with pool.acquire() as con:
        r = await con.fetchrow("SELECT * FROM bt_sessions WHERE id = $1 AND deleted_at IS NULL", sid)
    if not r:
        raise HTTPException(404, "Séance introuvable")
    return _bt_session_out(r, True)


@app.patch("/api/bt-sessions/{sid}", dependencies=[Depends(auth)])
async def patch_bt_session(sid: int, body: BtSessionPatch):
    async with pool.acquire() as con:
        r = await con.fetchrow("""
            UPDATE bt_sessions SET name = coalesce($2, name), summary = coalesce($3::jsonb, summary),
                                   trades = coalesce($4::jsonb, trades), updated_at = now()
            WHERE id = $1 AND deleted_at IS NULL RETURNING *""", sid, body.name,
            json.dumps(body.summary) if body.summary is not None else None,
            json.dumps(body.trades) if body.trades is not None else None)
    if not r:
        raise HTTPException(404, "Séance introuvable")
    return _bt_session_out(r, False)


@app.delete("/api/bt-sessions/{sid}", dependencies=[Depends(auth)])
async def hide_bt_session(sid: int):
    """masque la séance (les données restent en base)"""
    async with pool.acquire() as con:
        res = await con.execute("UPDATE bt_sessions SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL", sid)
    if res.endswith(" 0"):
        raise HTTPException(404, "Séance introuvable")
    return {"ok": True}


@app.websocket("/api/ws")
async def ws_endpoint(ws: WebSocket, token: str | None = None):
    if not _token_ok(token):
        await ws.close(code=4401)
        return
    await ws.accept()
    hub.clients[ws] = {}
    try:
        while True:
            msg = await ws.receive_json()
            if msg.get("action") == "subscribe":
                hub.clients[ws] = {"symbol": msg.get("symbol"), "tf": int(msg.get("tf", 60))}
                await ws.send_json({"type": "subscribed", **hub.clients[ws]})
            elif msg.get("action") == "ping":
                await ws.send_json({"type": "pong"})
    except (WebSocketDisconnect, ValueError):
        pass
    finally:
        hub.clients.pop(ws, None)


# --------------------------------------------------------------------------- #
# Moteur de stratégie
# --------------------------------------------------------------------------- #
def _epoch(dt):
    return int(dt.timestamp()) if dt else None


def _js(v):
    return json.loads(v) if isinstance(v, str) else v


TODAY = "(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')"


@app.get("/api/strategy-kinds", dependencies=[Depends(auth)])
async def strategy_kinds():
    async with pool.acquire() as con:
        rows = await con.fetch("SELECT kind, name, description, params FROM strategy_kinds ORDER BY name")
    return [{**dict(r), "params": _js(r["params"])} for r in rows]


class StrategyIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    kind: str
    symbol: str = Field(min_length=1, max_length=40)
    tf: int
    params: dict = {}
    mode: Literal["paper", "demo"] = "paper"
    enabled: bool = False
    stake: float = Field(1, gt=0, le=10000)
    duration: int = Field(5, ge=1, le=1440)
    duration_unit: Literal["t", "s", "m"] = "t"
    payout_ratio: float = Field(0.95, gt=0, le=10)
    max_trades_per_day: int = Field(20, ge=1, le=10000)
    max_daily_loss: float = Field(10, gt=0, le=1_000_000)


class StrategyPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=80)
    symbol: str | None = None
    tf: int | None = None
    params: dict | None = None
    mode: Literal["paper", "demo"] | None = None
    enabled: bool | None = None
    stake: float | None = Field(None, gt=0, le=10000)
    duration: int | None = Field(None, ge=1, le=1440)
    duration_unit: Literal["t", "s", "m"] | None = None
    payout_ratio: float | None = Field(None, gt=0, le=10)
    max_trades_per_day: int | None = Field(None, ge=1, le=10000)
    max_daily_loss: float | None = Field(None, gt=0, le=1_000_000)


async def _check_strategy(con, kind: str | None, tf: int | None):
    if kind is not None and not await con.fetchval("SELECT 1 FROM strategy_kinds WHERE kind=$1", kind):
        raise HTTPException(400, f"Type de stratégie inconnu : {kind} (le moteur est-il démarré ?)")
    if tf is not None and tf not in TIMEFRAMES:
        raise HTTPException(400, f"Unité de temps non collectée : {tf}")


async def _ensure_watched(con, symbol: str):
    """Une stratégie active a besoin des données de son actif."""
    await con.execute("""INSERT INTO watchlist(symbol) VALUES($1)
                         ON CONFLICT (symbol) DO UPDATE SET enabled = true""", symbol)


STRATEGY_SQL = f"""
    SELECT s.*, k.name AS kind_name,
      coalesce(d.n, 0) AS today_trades, coalesce(d.pnl, 0) AS today_pnl, coalesce(d.wins, 0) AS today_wins,
      coalesce(a.n, 0) AS total_trades, coalesce(a.pnl, 0) AS total_pnl, coalesce(a.wins, 0) AS total_wins,
      coalesce(a.open, 0) AS open_trades, coalesce(a.errors, 0) AS errors
    FROM strategies s
    LEFT JOIN strategy_kinds k ON k.kind = s.kind
    LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE status IN ('won','lost')) n, sum(profit) pnl,
                              count(*) FILTER (WHERE status='won') wins
                       FROM trades t WHERE t.strategy_id = s.id AND t.entry_time >= {TODAY}) d ON true
    LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE status IN ('won','lost')) n, sum(profit) pnl,
                              count(*) FILTER (WHERE status='won') wins,
                              count(*) FILTER (WHERE status='open') open,
                              count(*) FILTER (WHERE status='error') errors
                       FROM trades t WHERE t.strategy_id = s.id) a ON true
"""


def _strategy_out(r) -> dict:
    d = dict(r)
    d["params"] = _js(d["params"])
    d["created_at"], d["updated_at"] = _epoch(d["created_at"]), _epoch(d["updated_at"])
    return d


@app.get("/api/strategies", dependencies=[Depends(auth)])
async def list_strategies(symbol: str | None = None):
    async with pool.acquire() as con:
        rows = await con.fetch(STRATEGY_SQL + " WHERE $1::text IS NULL OR s.symbol = $1 ORDER BY s.id", symbol)
    return [_strategy_out(r) for r in rows]


@app.post("/api/strategies", dependencies=[Depends(auth)], status_code=201)
async def create_strategy(body: StrategyIn):
    async with pool.acquire() as con, con.transaction():
        await _check_strategy(con, body.kind, body.tf)
        sid = await con.fetchval("""
            INSERT INTO strategies(name, kind, symbol, tf, params, mode, enabled, stake, duration, duration_unit,
                                   payout_ratio, max_trades_per_day, max_daily_loss)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id""",
            body.name, body.kind, body.symbol, body.tf, json.dumps(body.params), body.mode, body.enabled,
            body.stake, body.duration, body.duration_unit, body.payout_ratio, body.max_trades_per_day,
            body.max_daily_loss)
        await _ensure_watched(con, body.symbol)
        row = await con.fetchrow(STRATEGY_SQL + " WHERE s.id = $1", sid)
    return _strategy_out(row)


@app.patch("/api/strategies/{sid}", dependencies=[Depends(auth)])
async def patch_strategy(sid: int, body: StrategyPatch):
    fields = body.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(400, "Rien à modifier")
    async with pool.acquire() as con, con.transaction():
        await _check_strategy(con, None, fields.get("tf"))
        if "params" in fields:
            fields["params"] = json.dumps(fields["params"])
        sets = ", ".join(f"{k} = ${i + 2}" for i, k in enumerate(fields))
        row = await con.fetchrow(f"UPDATE strategies SET {sets}, updated_at = now() WHERE id = $1 RETURNING symbol, enabled",
                                 sid, *fields.values())
        if not row:
            raise HTTPException(404, "Stratégie introuvable")
        if row["enabled"]:
            await _ensure_watched(con, row["symbol"])
        out = await con.fetchrow(STRATEGY_SQL + " WHERE s.id = $1", sid)
    return _strategy_out(out)


@app.delete("/api/strategies/{sid}", dependencies=[Depends(auth)])
async def delete_strategy(sid: int):
    async with pool.acquire() as con:
        await con.execute("DELETE FROM strategies WHERE id = $1", sid)
    return {"ok": True}


def _trade_out(r) -> dict:
    d = dict(r)
    for k in ("entry_time", "exit_time", "created_at"):
        d[k] = _epoch(d[k])
    return d


@app.get("/api/trades", dependencies=[Depends(auth)])
async def list_trades(symbol: str | None = None, strategy_id: int | None = None, since: int | None = None,
                      before: int | None = None, limit: int = Query(500, ge=1, le=5000)):
    """trades du moteur ; `before` (epoch) pour paginer vers les plus anciens"""
    async with pool.acquire() as con:
        rows = await con.fetch("""
            SELECT t.id, t.strategy_id, s.name AS strategy_name, t.mode, t.symbol, t.side, t.stake, t.payout,
                   t.duration, t.duration_unit, t.entry_time, t.entry_spot, t.exit_time, t.exit_spot, t.profit,
                   t.status, t.contract_id, t.error, t.created_at
            FROM trades t LEFT JOIN strategies s ON s.id = t.strategy_id
            WHERE ($1::text IS NULL OR t.symbol = $1) AND ($2::int IS NULL OR t.strategy_id = $2)
              AND ($3::bigint IS NULL OR t.entry_time >= to_timestamp($3))
              AND ($5::bigint IS NULL OR t.entry_time < to_timestamp($5))
            ORDER BY t.entry_time DESC LIMIT $4""", symbol, strategy_id, since, limit, before)
    return [_trade_out(r) for r in rows]


@app.get("/api/signals", dependencies=[Depends(auth)])
async def list_signals(strategy_id: int, limit: int = Query(100, ge=1, le=1000)):
    async with pool.acquire() as con:
        rows = await con.fetch("""SELECT id, strategy_id, symbol, tf, candle_ts, side, price, action, created_at
                                  FROM signals WHERE strategy_id = $1 ORDER BY id DESC LIMIT $2""", strategy_id, limit)
    return [{**dict(r), "candle_ts": _epoch(r["candle_ts"]), "created_at": _epoch(r["created_at"])} for r in rows]


class BacktestIn(BaseModel):
    strategy_id: int | None = None
    kind: str | None = None
    symbol: str | None = None
    tf: int | None = None
    params: dict | None = None
    stake: float | None = Field(None, gt=0)
    duration: int | None = Field(None, ge=1)
    duration_unit: Literal["t", "s", "m"] | None = None
    payout_ratio: float | None = Field(None, gt=0)
    days: float = Field(7, gt=0, le=365)
    date_to: int | None = None


@app.post("/api/backtests", dependencies=[Depends(auth)], status_code=201)
async def create_backtest(body: BacktestIn):
    """Les champs fournis remplacent ceux de la stratégie (permet de tester des variantes)."""
    cfg = {"stake": 1.0, "duration": 5, "duration_unit": "t", "payout_ratio": 0.95, "params": {}}
    async with pool.acquire() as con:
        if body.strategy_id is not None:
            st = await con.fetchrow("SELECT * FROM strategies WHERE id = $1", body.strategy_id)
            if not st:
                raise HTTPException(404, "Stratégie introuvable")
            cfg.update({k: st[k] for k in ("kind", "symbol", "tf", "stake", "duration", "duration_unit", "payout_ratio")})
            cfg["params"] = _js(st["params"])
        cfg.update({k: v for k, v in body.model_dump(exclude={"strategy_id", "days", "date_to"}).items() if v is not None})
        for k in ("kind", "symbol", "tf"):
            if k not in cfg:
                raise HTTPException(400, f"Champ manquant : {k}")
        await _check_strategy(con, cfg["kind"], cfg["tf"])
        end = body.date_to or int(time.time())
        bid = await con.fetchval("""
            INSERT INTO backtests(strategy_id, kind, symbol, tf, params, stake, duration, duration_unit, payout_ratio,
                                  date_from, date_to)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,to_timestamp($10),to_timestamp($11)) RETURNING id""",
            body.strategy_id, cfg["kind"], cfg["symbol"], cfg["tf"], json.dumps(cfg["params"]), cfg["stake"],
            cfg["duration"], cfg["duration_unit"], cfg["payout_ratio"], end - int(body.days * 86400), end)
    return {"id": bid}


def _backtest_out(r, with_trades: bool) -> dict:
    d = dict(r)
    d["params"] = _js(d["params"])
    d["stats"] = _js(d["stats"])
    d["trades"] = _js(d["trades"]) if with_trades else None
    for k in ("date_from", "date_to", "created_at", "finished_at"):
        d[k] = _epoch(d[k])
    return d


@app.get("/api/backtests", dependencies=[Depends(auth)])
async def list_backtests(strategy_id: int | None = None, limit: int = Query(20, ge=1, le=200)):
    async with pool.acquire() as con:
        rows = await con.fetch("""SELECT * FROM backtests WHERE $1::int IS NULL OR strategy_id = $1
                                  ORDER BY id DESC LIMIT $2""", strategy_id, limit)
    return [_backtest_out(r, False) for r in rows]


@app.get("/api/backtests/{bid}", dependencies=[Depends(auth)])
async def get_backtest(bid: int):
    async with pool.acquire() as con:
        r = await con.fetchrow("SELECT * FROM backtests WHERE id = $1", bid)
    if not r:
        raise HTTPException(404, "Backtest introuvable")
    return _backtest_out(r, True)


# --------------------------------------------------------------------------- #
# Analyse : tendance multi-timeframe
# --------------------------------------------------------------------------- #
TREND_TFS = [int(x) for x in os.getenv("TREND_TFS", "14400,3600,900").split(",")]


@app.get("/api/trend-config", dependencies=[Depends(auth)])
async def trend_config():
    return {"tfs": [{"tf": tf, "label": TF_LABELS.get(tf, f"{tf}s")} for tf in TREND_TFS]}


@app.get("/api/trends", dependencies=[Depends(auth)])
async def trends(symbol: str, since: int | None = None, limit: int = Query(20000, le=100000)):
    """États par unité de temps : [[début de bougie, état, force], ...] (ordre chronologique)."""
    out = {}
    async with pool.acquire() as con:
        for tf in TREND_TFS:
            rows = await con.fetch("""
                SELECT extract(epoch FROM ts)::bigint AS t, state, strength FROM trend_states
                WHERE symbol=$1 AND tf=$2 AND ($3::bigint IS NULL OR ts >= to_timestamp($3) - make_interval(secs => $2 * 2))
                ORDER BY ts DESC LIMIT $4""", symbol, tf, since, limit)
            out[str(tf)] = [[r["t"], r["state"], r["strength"]] for r in reversed(rows)]
    return {"tfs": TREND_TFS, "states": out}


@app.get("/api/trends/current", dependencies=[Depends(auth)])
async def trends_current():
    async with pool.acquire() as con:
        rows = await con.fetch("""
            SELECT w.symbol, coalesce(s.display_name, w.symbol) AS display_name, w.backfill_days,
                   ts.tf, ts.state, ts.strength, ts.adx, extract(epoch FROM ts.ts)::bigint AS t
            FROM watchlist w
            LEFT JOIN symbols s USING (symbol)
            LEFT JOIN LATERAL (
                SELECT DISTINCT ON (tf) tf, state, strength, adx, ts FROM trend_states x
                WHERE x.symbol = w.symbol AND x.tf = ANY($1::int[]) ORDER BY tf, ts DESC) ts ON true
            WHERE w.enabled ORDER BY w.symbol""", TREND_TFS)
    by = {}
    for r in rows:
        d = by.setdefault(r["symbol"], {"symbol": r["symbol"], "display_name": r["display_name"],
                                         "backfill_days": r["backfill_days"], "states": {}})
        if r["tf"] is not None:
            d["states"][str(r["tf"])] = {"state": r["state"], "strength": r["strength"], "adx": r["adx"],
                                         "time": r["t"]}
    for d in by.values():
        vals = [d["states"].get(str(tf), {}).get("state") for tf in TREND_TFS]
        d["align"] = None if None in vals else (1 if set(vals) == {1} else -1 if set(vals) == {-1} else 0)
        d["strength"] = round(sum(d["states"][str(tf)]["strength"] for tf in TREND_TFS) / len(TREND_TFS)) \
            if d["align"] is not None else None
    return list(by.values())


class TrendReportIn(BaseModel):
    symbols: list[str] = Field(min_length=1, max_length=20)
    days: int = Field(90, ge=7, le=365)
    variants: list[str] = []          # vide = toutes les variantes


@app.post("/api/trend-reports", dependencies=[Depends(auth)], status_code=201)
async def create_trend_report(body: TrendReportIn):
    async with pool.acquire() as con:
        rid = await con.fetchval("INSERT INTO trend_reports(symbols, tfs, days, variants) VALUES($1, $2, $3, $4) "
                                 "RETURNING id", body.symbols, TREND_TFS, body.days, body.variants)
    return {"id": rid}


def _report_out(r, full: bool) -> dict:
    d = dict(r)
    d["result"] = _js(d["result"]) if full else None
    d["created_at"], d["finished_at"] = _epoch(d["created_at"]), _epoch(d["finished_at"])
    return d


@app.get("/api/trend-reports", dependencies=[Depends(auth)])
async def list_trend_reports(limit: int = Query(10, ge=1, le=100)):
    async with pool.acquire() as con:
        rows = await con.fetch("SELECT * FROM trend_reports ORDER BY id DESC LIMIT $1", limit)
    return [_report_out(r, False) for r in rows]


@app.get("/api/trend-reports/{rid}", dependencies=[Depends(auth)])
async def get_trend_report(rid: int):
    async with pool.acquire() as con:
        r = await con.fetchrow("SELECT * FROM trend_reports WHERE id = $1", rid)
    if not r:
        raise HTTPException(404, "Rapport introuvable")
    return _report_out(r, True)


# --------------------------------------------------------------------------- #
# Portefeuille diversifié en paper trading (calculé par le moteur, voir services/engine/portfolio)
# --------------------------------------------------------------------------- #
@app.get("/api/portfolio", dependencies=[Depends(auth)])
async def portfolio(events: int = Query(50, ge=0, le=1000)):
    async with pool.acquire() as con:
        book = await con.fetchval("SELECT value FROM pf_meta WHERE key='book'")
        navs = await con.fetch("SELECT d, sleeve, nav, exposure FROM pf_nav ORDER BY d, sleeve")
        evs = await con.fetch("SELECT d, kind, payload FROM pf_events ORDER BY id DESC LIMIT $1", events)
    book = _js(book) if book else None
    series: dict[str, list] = {}
    for r in navs:
        series.setdefault(r["sleeve"], []).append({"d": r["d"].isoformat(), "nav": r["nav"], "exposure": r["exposure"]})
    # rendements mensuels du total (dernière valeur de chaque mois vs dernière valeur du mois précédent)
    monthly, prev, last_by_month = [], None, {}
    for p in series.get("total", []):
        last_by_month[p["d"][:7]] = p["nav"]
    start = book["capital"] if book else None
    for m in sorted(last_by_month):
        base = prev if prev is not None else start
        monthly.append({"mois": m, "nav": last_by_month[m], "rendement": (last_by_month[m] / base - 1) if base else None})
        prev = last_by_month[m]
    positions = []
    if book:
        for sleeve, sl in book["sleeves"].items():
            for sym, p in sl["pos"].items():
                px = book["last_px"].get(sym, p["price"])
                positions.append({"poche": sleeve, "symbole": sym, "unites": p["units"], "prix_entree": p["price"],
                                  "dernier_prix": px, "valeur": p["units"] * px, "depuis": p["since"]})
    return {"mode": "paper", "capital_initial": start, "dernier_jour": book["last_d"] if book else None,
            "valeur": series["total"][-1]["nav"] if series.get("total") else start,
            "poches": {k: v[-1] for k, v in series.items() if k != "total" and v},
            "positions": positions, "ordres_en_attente": book["pending"] if book else [],
            "mensuel": monthly, "historique": series.get("total", []),
            "journal": [{"d": r["d"].isoformat(), "type": r["kind"], **_js(r["payload"])} for r in evs]}



# --------------------------------------------------------------------------- #
# Trading simulé manuel (Monitor) — aucun ordre n'est envoyé à Deriv (voir sim.py)
# --------------------------------------------------------------------------- #
class SimAccountIn(BaseModel):
    name: str = Field("Compte simulé", min_length=1, max_length=60)
    balance: float = Field(500, gt=0, le=10_000_000)
    leverage: float = Field(100, ge=1, le=3000)
    commission_mode: Literal["pct", "per_lot", "none"] = "pct"
    commission_value: float = Field(0.024, ge=0, le=100)
    spread_pips: float = Field(0, ge=0, le=1000)
    stop_out_level: float = Field(50, ge=0, le=1000)


class SimAccountPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=60)
    leverage: float | None = Field(None, ge=1, le=3000)
    commission_mode: Literal["pct", "per_lot", "none"] | None = None
    commission_value: float | None = Field(None, ge=0, le=100)
    spread_pips: float | None = Field(None, ge=0, le=1000)
    stop_out_level: float | None = Field(None, ge=0, le=1000)


class SimAmount(BaseModel):
    amount: float = Field(ne=0, ge=-10_000_000, le=10_000_000)


class SimReset(BaseModel):
    balance: float = Field(500, gt=0, le=10_000_000)


class SimOrderIn(BaseModel):
    account_id: int
    symbol: str = Field(min_length=1, max_length=40)
    side: Literal["buy", "sell"]
    volume: float = Field(gt=0, le=1000)
    sl: float | None = Field(None, gt=0)
    tp: float | None = Field(None, gt=0)


class SimLevels(BaseModel):
    sl: float | None = Field(None, gt=0)
    tp: float | None = Field(None, gt=0)


def _sim_err(e: Exception):
    raise HTTPException(400, str(e))


@app.get("/api/sim/accounts", dependencies=[Depends(auth)])
async def sim_accounts():
    async with pool.acquire() as con:
        ids = [r["id"] for r in await con.fetch("SELECT id FROM sim_accounts ORDER BY id")]
        return [await sim.summary(con, i) for i in ids]


@app.post("/api/sim/accounts", dependencies=[Depends(auth)], status_code=201)
async def sim_create_account(body: SimAccountIn):
    async with pool.acquire() as con:
        aid = await con.fetchval("""INSERT INTO sim_accounts(name, balance, initial_balance, leverage, commission_mode,
                                    commission_value, spread_pips, stop_out_level) VALUES($1,$2,$2,$3,$4,$5,$6,$7) RETURNING id""",
                                 body.name, body.balance, body.leverage, body.commission_mode, body.commission_value,
                                 body.spread_pips, body.stop_out_level)
        await con.execute("INSERT INTO sim_ledger(account_id, kind, amount, balance, note) VALUES($1,'deposit',$2,$2,'dépôt initial')",
                          aid, body.balance)
        return await sim.summary(con, aid)


@app.get("/api/sim/accounts/{aid}", dependencies=[Depends(auth)])
async def sim_account(aid: int):
    async with pool.acquire() as con:
        s = await sim.summary(con, aid)
    if not s:
        raise HTTPException(404, "Compte introuvable")
    return s


@app.patch("/api/sim/accounts/{aid}", dependencies=[Depends(auth)])
async def sim_patch_account(aid: int, body: SimAccountPatch):
    fields = {k: v for k, v in body.model_dump().items() if v is not None}
    async with pool.acquire() as con:
        if fields:
            sets = ", ".join(f"{k} = ${i + 2}" for i, k in enumerate(fields))
            await con.execute(f"UPDATE sim_accounts SET {sets} WHERE id=$1", aid, *fields.values())
        s = await sim.summary(con, aid)
    if not s:
        raise HTTPException(404, "Compte introuvable")
    return s


@app.post("/api/sim/accounts/{aid}/deposit", dependencies=[Depends(auth)])
async def sim_deposit(aid: int, body: SimAmount):
    async with pool.acquire() as con:
        bal = await con.fetchval("UPDATE sim_accounts SET balance = balance + $2 WHERE id=$1 RETURNING balance", aid, body.amount)
        if bal is None:
            raise HTTPException(404, "Compte introuvable")
        await con.execute("INSERT INTO sim_ledger(account_id, kind, amount, balance, note) VALUES($1,$2,$3,$4,$5)",
                          aid, "deposit" if body.amount > 0 else "withdrawal", body.amount, bal,
                          "dépôt" if body.amount > 0 else "retrait")
        return await sim.summary(con, aid)


@app.post("/api/sim/accounts/{aid}/reset", dependencies=[Depends(auth)])
async def sim_reset(aid: int, body: SimReset):
    await sim.reset(aid, body.balance)
    return await sim_account(aid)


@app.get("/api/sim/accounts/{aid}/history", dependencies=[Depends(auth)])
async def sim_history(aid: int, limit: int = Query(200, ge=1, le=5000)):
    from sim import _pos_json
    async with pool.acquire() as con:
        pos = await con.fetch("SELECT * FROM sim_positions WHERE account_id=$1 AND status='closed' ORDER BY exit_time DESC LIMIT $2", aid, limit)
        led = await con.fetch("SELECT * FROM sim_ledger WHERE account_id=$1 ORDER BY id DESC LIMIT $2", aid, limit)
    return {"positions": [_pos_json(p) for p in pos],
            "ledger": [{"id": r["id"], "ts": _epoch(r["ts"]), "kind": r["kind"], "amount": r["amount"], "balance": r["balance"],
                        "note": r["note"], "position_id": r["position_id"]} for r in led]}


@app.post("/api/sim/orders", dependencies=[Depends(auth)], status_code=201)
async def sim_order(body: SimOrderIn):
    try:
        return await sim.open(body.account_id, body.symbol, body.side, body.volume, body.sl, body.tp)
    except ValueError as e:
        _sim_err(e)


@app.patch("/api/sim/positions/{pid}", dependencies=[Depends(auth)])
async def sim_modify(pid: int, body: SimLevels):
    try:
        return await sim.modify(pid, body.sl, body.tp)
    except ValueError as e:
        _sim_err(e)


@app.post("/api/sim/positions/{pid}/close", dependencies=[Depends(auth)])
async def sim_close(pid: int):
    try:
        out = await sim.close(pid, "manual")
    except ValueError as e:
        _sim_err(e)
    if out is None:
        raise HTTPException(404, "Position introuvable ou déjà clôturée")
    return out


@app.get("/api/sim/positions", dependencies=[Depends(auth)])
async def sim_positions_for_symbol(symbol: str, account_id: int | None = None, limit: int = Query(200, ge=1, le=2000)):
    """positions (ouvertes et clôturées) d'un actif, pour les afficher sur le graphique"""
    from sim import _pos_json
    async with pool.acquire() as con:
        rows = await con.fetch("""SELECT * FROM sim_positions WHERE symbol=$1 AND ($2::int IS NULL OR account_id=$2)
                                  ORDER BY id DESC LIMIT $3""", symbol, account_id, limit)
    return [_pos_json(r) for r in rows]



class SimPendingIn(BaseModel):
    account_id: int
    symbol: str = Field(min_length=1, max_length=40)
    side: Literal["buy", "sell"]
    type: Literal["limit", "stop"]
    price: float = Field(gt=0)
    volume: float = Field(gt=0, le=1000)
    sl: float | None = Field(None, gt=0)
    tp: float | None = Field(None, gt=0)
    expires_minutes: int | None = Field(None, ge=1, le=60 * 24 * 90)


class SimPendingPatch(BaseModel):
    price: float = Field(gt=0)
    sl: float | None = Field(None, gt=0)
    tp: float | None = Field(None, gt=0)


@app.post("/api/sim/pending", dependencies=[Depends(auth)], status_code=201)
async def sim_place(body: SimPendingIn):
    try:
        return await sim.place(body.account_id, body.symbol, body.side, body.type, body.price, body.volume,
                               body.sl, body.tp, body.expires_minutes)
    except ValueError as e:
        _sim_err(e)


@app.get("/api/sim/pending", dependencies=[Depends(auth)])
async def sim_pending(account_id: int, symbol: str | None = None, status: str = "pending", limit: int = Query(200, ge=1, le=2000)):
    """ordres différés d'un compte : status = pending (en attente) ou all (tous, y compris exécutés/annulés)"""
    from sim import _order_json
    async with pool.acquire() as con:
        rows = await con.fetch("""SELECT * FROM sim_orders WHERE account_id=$1 AND ($2::text IS NULL OR symbol=$2)
                                  AND ($3 = 'all' OR status = 'pending') ORDER BY id DESC LIMIT $4""",
                               account_id, symbol, status, limit)
    return [_order_json(r) for r in rows]


@app.patch("/api/sim/pending/{oid}", dependencies=[Depends(auth)])
async def sim_modify_pending(oid: int, body: SimPendingPatch):
    try:
        return await sim.modify_order(oid, body.price, body.sl, body.tp)
    except ValueError as e:
        _sim_err(e)


@app.post("/api/sim/pending/{oid}/cancel", dependencies=[Depends(auth)])
async def sim_cancel_pending(oid: int):
    out = await sim.cancel_order(oid)
    if out is None:
        raise HTTPException(404, "Ordre introuvable ou déjà exécuté / annulé")
    return out
