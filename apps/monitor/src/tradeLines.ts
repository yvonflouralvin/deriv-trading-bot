// Lignes pointillées des trades clôturés : du point d'entrée (heure, prix) au point de sortie, verte si gagnant,
// rouge si perdant. Dessinées sur le panneau des bougies (primitive Lightweight Charts).

import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, SeriesAttachedParameter, Time } from 'lightweight-charts'

export interface TradeSegment { t0: number; p0: number; t1: number; p1: number; win: boolean }
type Target = Parameters<IPrimitivePaneRenderer['draw']>[0]

export class TradeLinesPrimitive implements ISeriesPrimitive<Time> {
  private segs: TradeSegment[] = []
  private p: SeriesAttachedParameter<Time> | null = null
  private view: IPrimitivePaneView

  constructor() {
    this.view = { zOrder: () => 'top', renderer: () => ({ draw: (target: Target) => this.draw(target) }) }
  }
  attached(p: SeriesAttachedParameter<Time>) { this.p = p }
  detached() { this.p = null }
  paneViews() { return [this.view] }
  setSegments(s: TradeSegment[]) { this.segs = s; this.p?.requestUpdate() }

  private draw(target: Target) {
    const p = this.p
    if (!p || !this.segs.length) return
    const ts = p.chart.timeScale()
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr, bitmapSize }) => {
      ctx.lineWidth = Math.max(1, Math.round(1.5 * hr))
      ctx.setLineDash([4 * hr, 3 * hr])
      for (const s of this.segs) {
        const x0 = ts.timeToCoordinate(s.t0 as Time), x1 = ts.timeToCoordinate(s.t1 as Time)
        const y0 = p.series.priceToCoordinate(s.p0), y1 = p.series.priceToCoordinate(s.p1)
        if (x0 == null || x1 == null || y0 == null || y1 == null) continue
        if ((x1 as number) * hr < 0 || (x0 as number) * hr > bitmapSize.width) continue      // hors de l'écran
        ctx.strokeStyle = s.win ? 'rgba(38,166,154,0.95)' : 'rgba(239,83,80,0.95)'
        ctx.beginPath()
        ctx.moveTo(Math.round((x0 as number) * hr), Math.round(y0 * vr))
        ctx.lineTo(Math.round((x1 as number) * hr), Math.round(y1 * vr))
        ctx.stroke()
      }
      ctx.setLineDash([])
    })
  }
}
