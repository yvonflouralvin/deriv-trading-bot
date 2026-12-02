import type { DrawingKind } from 'lightweight-charts-drawing'
import type { Timeframe } from './api'

export const TOOLS: { kind: DrawingKind | null; icon: string; label: string }[] = [
  { kind: null, icon: '↖', label: 'Curseur' },
  { kind: 'trend-line', icon: '╱', label: 'Ligne de tendance' },
  { kind: 'ray', icon: '↗', label: 'Rayon' },
  { kind: 'horizontal-line', icon: '―', label: 'Ligne horizontale' },
  { kind: 'vertical-line', icon: '│', label: 'Ligne verticale' },
  { kind: 'parallel-channel', icon: '⫽', label: 'Canal parallèle' },
  { kind: 'rectangle', icon: '▭', label: 'Rectangle' },
  { kind: 'fib-retracement', icon: 'ƒ', label: 'Retracement de Fibonacci' },
  { kind: 'long-position', icon: '⬆', label: 'Position longue' },
  { kind: 'short-position', icon: '⬇', label: 'Position courte' },
  { kind: 'price-range', icon: '↕', label: 'Mesure de prix' },
  { kind: 'arrow-mark-up', icon: '▲', label: 'Flèche haut' },
  { kind: 'arrow-mark-down', icon: '▼', label: 'Flèche bas' },
]

interface Props {
  timeframes: Timeframe[]
  tf: number
  onTf: (tf: number) => void
  tool: DrawingKind | null
  onTool: (k: DrawingKind | null) => void
  magnet: boolean
  onMagnet: (on: boolean) => void
  onClearDrawings: () => void
  live: boolean
}

export function TopBar(p: Props) {
  return (
    <header className="topbar">
      <div className="group">
        {p.timeframes.map((t) => (
          <button key={t.tf} className={t.tf === p.tf ? 'on' : ''} onClick={() => p.onTf(t.tf)}>{t.label}</button>
        ))}
      </div>
      <div className="group right">
        <span className={`dot ${p.live ? 'ok' : 'ko'}`} title="Flux temps réel" />
        <span className="muted small">{p.live ? 'temps réel' : 'hors ligne'}</span>
      </div>
    </header>
  )
}

export function DrawBar(p: Props) {
  return (
    <nav className="drawbar">
      {TOOLS.map((t) => (
        <button
          key={t.label}
          title={t.label}
          className={p.tool === t.kind ? 'on' : ''}
          onClick={() => p.onTool(t.kind)}
        >
          {t.icon}
        </button>
      ))}
      <hr />
      <button title="Aimant (accroche aux prix OHLC)" className={p.magnet ? 'on' : ''} onClick={() => p.onMagnet(!p.magnet)}>🧲</button>
      <button title="Effacer tous les dessins de cet actif" onClick={p.onClearDrawings}>🗑</button>
    </nav>
  )
}
