// Accès à l'API de la plateforme (même origine : /api, relayé par nginx).

export interface Candle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume?: number | null        // volume en ticks (changements de prix) ; null = inconnu
}

export interface SymbolInfo {
  symbol: string
  display_name: string
  market_display: string | null
  submarket_display: string | null
  exchange_open: boolean | null
  watched: boolean
}

/** séance du backtest graphique enregistrée sur le serveur */
export interface BtSessionIn {
  name: string; symbol: string; tf: number; tool: string; period_from: string | null; period_to: string | null
  settings: Record<string, unknown>; summary: Record<string, unknown>; trades: unknown[]
}
export interface BtSession extends Omit<BtSessionIn, 'trades'> { id: number; created_at: string; updated_at: string; trades?: unknown[] }

export interface WatchItem {
  symbol: string
  display_name: string
  market_display: string | null
  enabled: boolean
  backfill_days: number
  last_price: number | null
  last_time: number | null
}

export interface Timeframe {
  tf: number
  label: string
}

export interface CollectorStatus {
  alive: boolean
  age_s: number
  connected: boolean
  symbols: string[]
  failed: Record<string, string>
  ticks_written: number
}

export interface ParamSpec {
  key: string
  label: string
  default: number
  min: number
  max: number
  step: number
}

export interface StrategyKind {
  kind: string
  name: string
  description: string
  params: ParamSpec[]
}

export type Mode = 'paper' | 'demo'
export type DurationUnit = 't' | 's' | 'm'

export interface StrategyConfig {
  name: string
  kind: string
  symbol: string
  tf: number
  params: Record<string, number>
  mode: Mode
  enabled: boolean
  stake: number
  duration: number
  duration_unit: DurationUnit
  payout_ratio: number
  max_trades_per_day: number
  max_daily_loss: number
}

export interface StrategyRow extends StrategyConfig {
  id: number
  kind_name: string | null
  today_trades: number
  today_pnl: number
  today_wins: number
  total_trades: number
  total_pnl: number
  total_wins: number
  open_trades: number
  errors: number
}

export interface Trade {
  id: number
  strategy_id: number | null
  strategy_name?: string | null
  mode: Mode
  symbol: string
  side: 'CALL' | 'PUT'
  stake: number
  payout: number | null
  status: 'open' | 'won' | 'lost' | 'error'
  entry_time: number
  entry_spot: number | null
  exit_time: number | null
  exit_spot: number | null
  profit: number | null
  error: string | null
}

export interface StrategySignal {
  id: number
  strategy_id: number
  symbol: string
  tf: number
  candle_ts: number
  side: 'CALL' | 'PUT'
  price: number
  action: string            // ex. « traded:paper », « skipped:limite de trades du jour atteinte »
  created_at: number
}

export interface BacktestTrade {
  time: number
  side: 'CALL' | 'PUT'
  entry: number
  exit: number
  exit_time: number
  won: boolean
  profit: number
}

export interface BacktestStats {
  trades: number
  wins: number
  losses: number
  win_rate: number | null
  breakeven_win_rate: number
  pnl: number
  max_drawdown: number
  profit_factor: number | null
  best_win_streak: number
  worst_loss_streak: number
  skipped_signals: number
  unresolved_signals?: number
  resolution: string
  equity: [number, number][]
  bars: number
}

export interface Backtest {
  id: number
  strategy_id: number | null
  kind: string
  symbol: string
  tf: number
  params: Record<string, number>
  duration: number
  duration_unit: DurationUnit
  date_from: number
  date_to: number
  status: 'pending' | 'running' | 'done' | 'error'
  stats: BacktestStats | null
  trades: BacktestTrade[] | null
  error: string | null
  created_at: number
}

export interface TrendNow {
  symbol: string
  display_name: string
  backfill_days: number
  states: Record<string, { state: number; strength: number; adx: number | null; time: number }>
  align: number | null
  strength: number | null
}

export interface TrendSeries {
  tfs: number[]
  states: Record<string, [number, number, number][]>   // [début de bougie, état, force]
}

export interface GroupStats {
  n: number
  share?: number | null
  pct_up?: number | null
  mean_fwd?: number | null
  hit?: number | null
  edge_hit?: number | null
  mean_dir?: number | null
  edge_move?: number | null
  mfe?: number | null
  mae?: number | null
  mfe_mae?: number | null
  episodes?: number
  episode_hit?: number | null
  ci?: number | null
  in_sample?: GroupStats
  out_of_sample?: GroupStats
}

export interface Stability {
  bars: number
  share_up: number
  share_down: number
  share_neutral: number
  flips_per_day: number
  median_run_hours: number
  mean_strength: number
}

export interface LagStats {
  legs: number
  detected?: number
  missed_pct?: number | null
  lag_hours_median?: number | null
  done_pct_median?: number | null
}

export interface SymbolReport {
  symbol: string
  samples: number
  period_start: number
  horizons: Record<string, Record<string, GroupStats>>
  stability: Record<string, Stability>
  lag: LagStats
}

export interface VariantReport {
  id: string
  name: string
  description: string
  tfs: number[]
  align_mode: 'all' | 'bias'
  symbols: SymbolReport[]
  skipped: string[]
  pooled: Record<string, Record<string, GroupStats>>
  lag: LagStats
  period_start: number | null
}

export interface TrendReport {
  id: number
  symbols: string[]
  tfs: number[]
  days: number
  status: 'pending' | 'running' | 'done' | 'error'
  error: string | null
  created_at: number
  result: {
    variants?: VariantReport[]
    missing: string[]
    horizons: number[]
  } | null
}

const BASE = import.meta.env.VITE_API_URL ?? ''
const TOKEN_KEY = 'monitor.token'

export const auth = {
  get: () => localStorage.getItem(TOKEN_KEY) ?? '',
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
}

export class AuthError extends Error {}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  const token = auth.get()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const res = await fetch(`${BASE}/api${path}`, { ...init, headers })
  if (res.status === 401) throw new AuthError('Token invalide')
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json() as Promise<T>
}

/** Une case de l'exploration des réglages IA (h × n) : scores sur les 70 % anciens (sel) et les 30 % récents (val). */
export interface AiScanCell {
  h: number; n: number; kind: 'direction' | 'range'
  sel: number | null; val: number | null; val_ci: number | null; val_n: number; sel_n: number
  ref?: string; ref_sel?: number | null; ref_val?: number | null; ref_val_ci?: number | null   // direction : justesse (0..1)
  cov_sel?: number | null; cov_val?: number | null; ref_cov_val?: number | null               // fourchette : gain en %
}
export interface AiScan {
  id: number; symbol: string; tf: number; params: Record<string, number>
  status: 'pending' | 'running' | 'done' | 'error'; progress: number; error: string | null
  created_at: number; finished_at: number | null
  result: { grid_h: number[]; grid_n: number[]; eval: number; split: number; from: number; to: number; cells: AiScanCell[]; error?: string } | null
}

/** IA calculée par le moteur (GET /ai/predictions) */
export interface AiServer {
  id: number | null
  status: 'pending' | 'training' | 'ready' | 'waiting' | 'error' | 'refused'
  error: string | null
  model?: string
  last_trained?: number | null
  predictions: ([number, number] | [number, number, number[]])[]   // [t, proba] ; fourchette : + prix des quantiles
}

export const api = {
  news: (q: { symbol?: string; currencies?: string; impact?: NewsImpact; start?: number; end?: number }) =>
    call<NewsList>(`/news?${new URLSearchParams(Object.entries(q).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)])).toString()}`),
  simAccounts: () => call<SimAccount[]>('/sim/accounts'),
  simAccount: (id: number) => call<SimAccount>(`/sim/accounts/${id}`),
  simCreate: (b: SimSettings & { balance: number }) => call<SimAccount>('/sim/accounts', { method: 'POST', body: JSON.stringify(b) }),
  simPatch: (id: number, b: Partial<SimSettings>) => call<SimAccount>(`/sim/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  simDeposit: (id: number, amount: number) => call<SimAccount>(`/sim/accounts/${id}/deposit`, { method: 'POST', body: JSON.stringify({ amount }) }),
  simReset: (id: number, balance: number) => call<SimAccount>(`/sim/accounts/${id}/reset`, { method: 'POST', body: JSON.stringify({ balance }) }),
  simHistory: (id: number, limit = 200) => call<{ positions: SimPosition[]; ledger: SimLedger[] }>(`/sim/accounts/${id}/history?limit=${limit}`),
  simOrder: (b: { account_id: number; symbol: string; side: 'buy' | 'sell'; volume: number; sl?: number | null; tp?: number | null }) =>
    call<SimPosition>('/sim/orders', { method: 'POST', body: JSON.stringify(b) }),
  simModify: (id: number, sl: number | null, tp: number | null) =>
    call<SimPosition>(`/sim/positions/${id}`, { method: 'PATCH', body: JSON.stringify({ sl, tp }) }),
  simClose: (id: number) => call<SimPosition>(`/sim/positions/${id}/close`, { method: 'POST' }),
  simPlace: (b: { account_id: number; symbol: string; side: 'buy' | 'sell'; type: OrderType; price: number; volume: number;
                  sl?: number | null; tp?: number | null; expires_minutes?: number | null }) =>
    call<SimOrder>('/sim/pending', { method: 'POST', body: JSON.stringify(b) }),
  simPending: (account_id: number, symbol?: string, all = false) =>
    call<SimOrder[]>(`/sim/pending?account_id=${account_id}${symbol ? `&symbol=${encodeURIComponent(symbol)}` : ''}${all ? '&status=all' : ''}`),
  simModifyPending: (id: number, price: number, sl: number | null, tp: number | null) =>
    call<SimOrder>(`/sim/pending/${id}`, { method: 'PATCH', body: JSON.stringify({ price, sl, tp }) }),
  simCancelPending: (id: number) => call<SimOrder>(`/sim/pending/${id}/cancel`, { method: 'POST' }),
  simPositions: (symbol: string, account_id?: number) =>
    call<SimPosition[]>(`/sim/positions?symbol=${encodeURIComponent(symbol)}${account_id ? `&account_id=${account_id}` : ''}`),
  health: () => call<{ ok: boolean; auth_required: boolean }>('/health'),
  status: () => call<Record<string, CollectorStatus>>('/status'),
  timeframes: () => call<Timeframe[]>('/timeframes'),
  symbols: (q: string) => call<SymbolInfo[]>(`/symbols?q=${encodeURIComponent(q)}&limit=30`),
  watchlist: () => call<WatchItem[]>('/watchlist'),
  addWatch: (symbol: string, backfill_days = 7) =>
    call('/watchlist', { method: 'POST', body: JSON.stringify({ symbol, backfill_days }) }),
  patchWatch: (symbol: string, body: { enabled?: boolean }) =>
    call(`/watchlist/${encodeURIComponent(symbol)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  removeWatch: (symbol: string) =>
    call(`/watchlist/${encodeURIComponent(symbol)}`, { method: 'DELETE' }),
  candles: (symbol: string, tf: number, before?: number, limit = 1500) =>
    call<Candle[]>(
      `/candles?symbol=${encodeURIComponent(symbol)}&tf=${tf}&limit=${limit}` +
        (before ? `&before=${before}` : ''),
    ),
  aiPredictions: (q: Record<string, string | number>) =>
    call<AiServer>(`/ai/predictions?${new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]))}`),
  aiScanCreate: (symbol: string, tf: number, params: Record<string, number>) =>
    call<AiScan>('/ai/scans', { method: 'POST', body: JSON.stringify({ symbol, tf, params }) }),
  aiScans: (symbol: string, tf: number) => call<AiScan[]>(`/ai/scans?symbol=${encodeURIComponent(symbol)}&tf=${tf}`),
  aiScan: (id: number) => call<AiScan>(`/ai/scans/${id}`),
  btSessions: () => call<BtSession[]>('/bt-sessions'),
  btSession: (id: number) => call<BtSession>(`/bt-sessions/${id}`),
  btSessionCreate: (b: BtSessionIn) => call<BtSession>('/bt-sessions', { method: 'POST', body: JSON.stringify(b) }),
  btSessionPatch: (id: number, b: Partial<Pick<BtSessionIn, 'name' | 'summary' | 'trades'>>) =>
    call<BtSession>(`/bt-sessions/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  btSessionHide: (id: number) => call(`/bt-sessions/${id}`, { method: 'DELETE' }),
  drawings: (symbol: string) => call<unknown[]>(`/drawings/${encodeURIComponent(symbol)}`),
  saveDrawings: (symbol: string, json: string) =>
    call(`/drawings/${encodeURIComponent(symbol)}`, { method: 'PUT', body: json }),
  kinds: () => call<StrategyKind[]>('/strategy-kinds'),
  strategies: () => call<StrategyRow[]>('/strategies'),
  createStrategy: (c: StrategyConfig) => call<StrategyRow>('/strategies', { method: 'POST', body: JSON.stringify(c) }),
  patchStrategy: (id: number, c: Partial<StrategyConfig>) =>
    call<StrategyRow>(`/strategies/${id}`, { method: 'PATCH', body: JSON.stringify(c) }),
  deleteStrategy: (id: number) => call(`/strategies/${id}`, { method: 'DELETE' }),
  trades: (q: { symbol?: string; strategy_id?: number; since?: number; before?: number; limit?: number }) =>
    call<Trade[]>(`/trades?${new URLSearchParams(
      Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]),
    )}`),
  signals: (strategy_id: number, limit = 300) => call<StrategySignal[]>(`/signals?strategy_id=${strategy_id}&limit=${limit}`),
  runBacktest: (strategy_id: number, days: number) =>
    call<{ id: number }>('/backtests', { method: 'POST', body: JSON.stringify({ strategy_id, days }) }),
  backtests: (strategy_id: number) => call<Backtest[]>(`/backtests?strategy_id=${strategy_id}&limit=10`),
  backtest: (id: number) => call<Backtest>(`/backtests/${id}`),
  trendConfig: () => call<{ tfs: Timeframe[] }>('/trend-config'),
  trends: (symbol: string, since?: number) =>
    call<TrendSeries>(`/trends?symbol=${encodeURIComponent(symbol)}${since ? `&since=${since}` : ''}`),
  trendsNow: () => call<TrendNow[]>('/trends/current'),
  runTrendReport: (symbols: string[], days: number) =>
    call<{ id: number }>('/trend-reports', { method: 'POST', body: JSON.stringify({ symbols, days }) }),
  trendReport: (id: number) => call<TrendReport>(`/trend-reports/${id}`),
  trendReports: () => call<TrendReport[]>('/trend-reports'),
}


// ---- trading simulé (aucun ordre envoyé à Deriv) ---------------------------
export type CommissionMode = 'pct' | 'per_lot' | 'none'

export interface SimSettings {
  name: string
  leverage: number
  commission_mode: CommissionMode
  commission_value: number
  spread_pips: number
  stop_out_level: number
}

export interface SimPosition {
  id: number
  account_id: number
  symbol: string
  side: 'buy' | 'sell'
  volume: number
  units: number
  entry_price: number
  entry_time: number
  sl: number | null
  tp: number | null
  margin: number
  commission: number
  status: 'open' | 'closed'
  exit_price: number | null
  exit_time: number | null
  pnl: number | null
  close_reason: string | null
  close_reason_label: string | null
  current_price?: number | null
}

export interface SimAccount extends SimSettings {
  id: number
  currency: string
  balance: number
  initial_balance: number
  created_at: number
  equity: number
  floating_pnl: number
  margin_used: number
  free_margin: number
  margin_level: number | null
  positions: SimPosition[]
  stats: { closed_trades: number; win_rate: number | null; realized_pnl: number; return_pct: number }
}

export type OrderType = 'limit' | 'stop'
export interface SimOrder {
  id: number
  account_id: number
  symbol: string
  side: 'buy' | 'sell'
  type: OrderType
  label: string
  price: number
  volume: number
  sl: number | null
  tp: number | null
  status: 'pending' | 'filling' | 'filled' | 'cancelled' | 'expired' | 'rejected'
  created_at: number
  expires_at: number | null
  closed_at: number | null
  fill_price: number | null
  position_id: number | null
  reason: string | null
}

export type NewsImpact = 'low' | 'medium' | 'high'
export interface NewsEvent { id: number; time: number; currency: string; title: string; impact: NewsImpact | 'holiday'; forecast: string | null; previous: string | null; actual: string | null }
export interface NewsPrefs { show: boolean; impact: NewsImpact; scope: 'symbol' | 'all' }
export const DEFAULT_NEWS: NewsPrefs = { show: true, impact: 'medium', scope: 'symbol' }
export interface NewsList { currencies: string[] | null; updated_at: number | null; events: NewsEvent[] }

export interface SimLedger { id: number; ts: number; kind: string; amount: number; balance: number; note: string | null; position_id: number | null }

export type LiveMessage =
  | { type: 'tick'; symbol: string; time: number; price: number }
  | { type: 'candle'; symbol: string; tf: number; candle: Candle }
  | { type: 'trade'; symbol: string; trade: Trade }
  | { type: 'signal'; symbol: string; strategy_id: number; side: string; time: number; price: number; action: string }
  | { type: 'sim'; event: 'open' | 'close' | 'modify' | 'order'; symbol: string; account_id: number; position?: SimPosition; order?: SimOrder }
  | { type: 'subscribed' | 'pong' }

/** WebSocket temps réel avec reconnexion automatique. */
export class LiveFeed {
  private ws: WebSocket | null = null
  private sub: { symbol: string; tf: number } | null = null
  private closed = false
  private retry = 1000
  private onMessage: (m: LiveMessage) => void
  private onState: (connected: boolean) => void

  constructor(onMessage: (m: LiveMessage) => void, onState: (connected: boolean) => void) {
    this.onMessage = onMessage
    this.onState = onState
    this.open()
  }

  private open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const host = BASE ? new URL(BASE).host : location.host
    const token = auth.get()
    const ws = new WebSocket(`${proto}://${host}/api/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`)
    this.ws = ws
    ws.onopen = () => {
      this.retry = 1000
      this.onState(true)
      if (this.sub) ws.send(JSON.stringify({ action: 'subscribe', ...this.sub }))
    }
    ws.onmessage = (e) => this.onMessage(JSON.parse(e.data) as LiveMessage)
    ws.onclose = () => {
      this.onState(false)
      if (this.closed) return
      setTimeout(() => this.open(), this.retry)
      this.retry = Math.min(this.retry * 2, 15000)
    }
  }

  subscribe(symbol: string, tf: number) {
    this.sub = { symbol, tf }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ action: 'subscribe', symbol, tf }))
    }
  }

  close() {
    this.closed = true
    this.ws?.close()
  }
}
