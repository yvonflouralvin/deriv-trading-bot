// Signaux « de structure » (déc. 2026) : ils ne lisent pas le dessin des bougies mais des situations où le marché
// a une raison concrète de se comporter autrement : volatilité comprimée (un mouvement va venir), niveaux ronds
// (les ordres s'y accumulent), chocs (flux forcés). Chacun a un mode « contrôle » pour le comparer au hasard.
// Signaux sur bougies clôturées, entrée à la clôture de la bougie du signal (causal).

import type { Candle } from './api'
import { atrSeries, bollingerSeries } from './indicators'
import type { RawSignal } from './signals'

const fr = (v: number, d: number) => v.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d })
const px = (x: number) => x.toFixed(x >= 100 ? 3 : 5)

// ---- 1. compression puis expansion ----------------------------------------------------------------------------
/** Largeur de Bollinger parmi les plus basses des L dernières bougies = compression. On mémorise la « boîte »
 *  (plus haut / plus bas des dernières bougies) ; la première clôture au-delà d'un bord, dans le délai, donne le signal. */
export function compression(b: Candle[], p: Record<string, number>, pip: number): RawSignal[] {
  const cl = b.map((x) => x.close), bb = bollingerSeries(cl, p.bb, 2), out: RawSignal[] = []
  const width: (number | null)[] = bb.up.map((u, i) => (u == null || bb.low[i] == null || !bb.mid[i] ? null : (u - bb.low[i]!) / bb.mid[i]!))
  let box: { hi: number; lo: number; until: number; rank: number; from: number } | null = null
  for (let i = 0; i < b.length; i++) {
    const x = b[i]
    // 1) une boîte armée : cassure ?
    if (box && i > box.from) {
      if (i > box.until) box = null
      else {
        const buf = p.buf * pip
        const upB = x.close > box.hi + buf, dnB = x.close < box.lo - buf
        if (upB || dnB) {
          const brk: 'up' | 'down' = upB ? 'up' : 'down'
          const side: 'up' | 'down' = p.mode === 1 ? (brk === 'up' ? 'down' : 'up') : brk
          const h = box.hi - box.lo
          out.push({ i, side, label: p.mode === 1 ? 'Contre la cassure' : 'Expansion',
            detail: `compression (largeur Bollinger dans les ${fr(box.rank, 0)} % les plus basses) puis clôture ${brk === 'up' ? 'au-dessus' : 'au-dessous'} `
              + `de la boîte ${px(box.lo)}–${px(box.hi)} (${fr(h / pip, 1)} pips)${p.mode === 1 ? ' · mode contrôle : trade à l’inverse' : ''}`,
            // objectif = hauteur de la boîte reportée ; stop = bord opposé
            target: side === 'up' ? x.close + h : x.close - h,
            stop: side === 'up' ? box.lo : box.hi })
          box = null
          continue
        }
      }
    }
    // 2) nouvelle compression ?
    const w = width[i]
    if (w == null || i < p.look || box) continue
    let below = 0, n = 0
    for (let k = i - p.look + 1; k <= i; k++) { const v = width[k]; if (v != null) { n++; if (v <= w) below++ } }
    if (!n || (100 * below) / n > p.pct) continue
    const k0 = Math.max(0, i - p.box + 1)
    let hi = -Infinity, lo = Infinity
    for (let k = k0; k <= i; k++) { hi = Math.max(hi, b[k].high); lo = Math.min(lo, b[k].low) }
    box = { hi, lo, until: i + p.wait, rank: (100 * below) / n, from: i }
  }
  return out
}

// ---- 2. niveaux ronds ---------------------------------------------------------------------------------------
/** Rebond : la bougie touche un niveau rond en venant d'un côté et clôture du même côté → trade à l'opposé du niveau.
 *  Cassure : la clôture franchit le niveau d'au moins « dépassement » pips → trade dans le sens de la cassure.
 *  Le décalage déplace tous les niveaux (ex. 23 pips) : sert de contrôle, des niveaux « quelconques » ne devraient rien donner. */
export function roundLevels(b: Candle[], p: Record<string, number>, pip: number): RawSignal[] {
  const step = Math.max(1, p.step) * pip, off = p.offset * pip, need = p.over * pip, out: RawSignal[] = []
  const mode = p.mode   // 0 rebond, 1 cassure, 2 les deux
  for (let i = 1; i < b.length; i++) {
    const x = b[i], prev = b[i - 1].close
    const k0 = Math.ceil((Math.min(x.low, prev) - off) / step), k1 = Math.floor((Math.max(x.high, prev) - off) / step)
    if (k1 - k0 > 20) continue                       // pas trop petit pour cette bougie : on ignore
    for (let k = k0; k <= k1; k++) {
      const L = off + k * step
      const name = `niveau ${px(L)}${p.offset ? ` (décalé de ${fr(p.offset, 0)} pips : contrôle)` : ''}`
      if (mode !== 1) {
        if (prev < L && x.high >= L && x.close < L) {
          out.push({ i, side: 'down', label: 'Rejet niveau rond', detail: `${name} touché par le haut de la bougie, clôture dessous (${fr((L - x.close) / pip, 1)} pips)`, stop: L + need, target: x.close - (L + need - x.close) })
          break
        }
        if (prev > L && x.low <= L && x.close > L) {
          out.push({ i, side: 'up', label: 'Rejet niveau rond', detail: `${name} touché par le bas de la bougie, clôture dessus (${fr((x.close - L) / pip, 1)} pips)`, stop: L - need, target: x.close + (x.close - (L - need)) })
          break
        }
      }
      if (mode !== 0) {
        if (prev < L && x.close >= L + need) { out.push({ i, side: 'up', label: 'Cassure niveau rond', detail: `${name} franchi à la hausse (+${fr((x.close - L) / pip, 1)} pips)`, stop: L - need }); break }
        if (prev > L && x.close <= L - need) { out.push({ i, side: 'down', label: 'Cassure niveau rond', detail: `${name} franchi à la baisse (−${fr((L - x.close) / pip, 1)} pips)`, stop: L + need }); break }
      }
    }
  }
  return out
}

// ---- 3. réaction aux chocs -----------------------------------------------------------------------------------
/** Bougie anormale : étendue (haut − bas) ou corps ≥ k × ATR des bougies d'avant. Après « attente » bougies,
 *  trade dans le sens du choc (prolongement) ou contre (retour). */
export function shocks(b: Candle[], p: Record<string, number>, pip: number): RawSignal[] {
  const A = atrSeries(b, p.atr), out: RawSignal[] = []
  for (let i = 1; i + p.wait < b.length; i++) {
    const a = A[i - 1], x = b[i]
    if (a == null || a <= 0) continue
    const size = p.measure === 1 ? Math.abs(x.close - x.open) : x.high - x.low
    if (size < p.k * a || x.close === x.open) continue
    const dir: 'up' | 'down' = x.close > x.open ? 'up' : 'down'
    const side: 'up' | 'down' = p.mode === 1 ? (dir === 'up' ? 'down' : 'up') : dir
    const j = i + p.wait
    out.push({ i: j, side, label: p.mode === 1 ? 'Retour après choc' : 'Suite du choc',
      detail: `choc ${dir === 'up' ? 'haussier' : 'baissier'} de ${fr(size / a, 1)} ATR (${fr(size / pip, 1)} pips) `
        + `${p.wait ? `il y a ${p.wait} bougie${p.wait > 1 ? 's' : ''}` : 'sur cette bougie'} · trade ${p.mode === 1 ? 'contre' : 'dans le sens du'} choc`,
      stop: side === 'up' ? x.low : x.high })
    i += p.wait        // pas deux signaux pour le même épisode
  }
  return out
}
