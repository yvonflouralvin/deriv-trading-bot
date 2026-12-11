// Money management : des règles ajoutées à un outil de signaux qui trade, qui décident si on a encore le droit de
// trader AUJOURD'HUI (jour UTC, comme l'heure du graphique). Une fois une limite atteinte, plus aucun trade jusqu'au
// lendemain 00:00 UTC. Comme pour les suppresseurs de biais, les signaux refusés restent marqués (⛔) et leur
// résultat est compté à part. Seuls les trades PRIS comptent (nombre, pertes) ; une perte compte le jour où le trade
// se ferme, et seulement quand sa fermeture est connue (aucune donnée future).

import type { IndicatorParam } from './indicators'
import { DERIV_FEES, isForex, pipSize, tradeCalc } from './instruments'

export type MoneyKind = 'trades' | 'hours' | 'loss'
export interface MoneyRule { uid: string; kind: MoneyKind; on: boolean; params: Record<string, number> }

export interface MoneyDef { kind: MoneyKind; name: string; description: string; params: IndicatorParam[] }
export const MONEY_DEFS: MoneyDef[] = [
  { kind: 'trades', name: 'Trades par jour', description: 'Au plus N trades pris par jour (hedging : N cycles démarrés par jour).',
    params: [{ key: 'max', label: 'Trades maximum par jour', default: 3, min: 1, max: 500, step: 1 }] },
  { kind: 'hours', name: 'Tranche horaire', description: 'On ne prend un trade que si le signal tombe (clôture de sa bougie) dans la tranche. '
      + 'Heure UTC, comme le graphique. Si le début est après la fin, la tranche passe minuit. '
      + 'Hedging : seul le démarrage du cycle doit être dans la tranche ; un cycle commencé va jusqu’au bout.',
    params: [{ key: 'deb', label: 'Début (minutes)', default: 7 * 60, min: 0, max: 1439, step: 15 },
             { key: 'fin', label: 'Fin (minutes)', default: 17 * 60, min: 0, max: 1440, step: 15 }] },
  { kind: 'loss', name: 'Perte max du jour', description: 'Dès que la perte du jour (trades fermés, commission comprise) atteint la limite, '
      + 'plus de trade jusqu’au lendemain. En % : par rapport au solde du début de la journée. '
      + 'Hedging : compte les trades des cycles fermés ; solde, lot et commission sont ceux de l’outil.',
    params: [{ key: 'mode', label: 'Unité', default: 0, min: 0, max: 1, step: 1, options: ['points', '% du solde'] },
             { key: 'value', label: 'Perte maximum', default: 50, min: 0.01, max: 1e6, step: 1 },
             { key: 'solde', label: 'Solde de départ ($, pour le %)', default: 1000, min: 1, max: 1e9, step: 100 },
             { key: 'lot', label: 'Lot par trade (pour le %)', default: 0.1, min: 0.001, max: 1000, step: 0.01 },
             { key: 'comm', label: 'Commission % du nominal (0 = Deriv)', default: 0, min: 0, max: 5, step: 0.001 }] },
]
export const moneyDef = (k: MoneyKind) => MONEY_DEFS.find((d) => d.kind === k)!

export function newMoneyRule(kind: MoneyKind): MoneyRule {
  return { uid: `mm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, kind, on: true,
           params: Object.fromEntries(moneyDef(kind).params.map((p) => [p.key, p.default])) }
}

export const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`
const fr = (v: number, d = 2) => v.toLocaleString('fr-FR', { maximumFractionDigits: d })
const q = (r: MoneyRule) => ({ ...Object.fromEntries(moneyDef(r.kind).params.map((p) => [p.key, p.default])), ...r.params })

export function moneyLabel(r: MoneyRule): string {
  const p = q(r)
  if (r.kind === 'trades') return `Au plus ${p.max} trade${p.max > 1 ? 's' : ''} par jour`
  if (r.kind === 'hours') return `Trades de ${hhmm(p.deb)} à ${hhmm(p.fin)} (UTC)`
  return `Perte max ${fr(p.value)} ${p.mode ? '% du solde' : 'pts'} par jour`
}

/** trade pris, tel que vu par le money management */
interface Taken { at: number; price: number; side: 'up' | 'down'; lot: number; group?: number; exit?: { time: number; price: number; pips: number } }

/**
 * Contrôle des règles pour un outil. `check(barTime, closeTime)` : raison du refus ou null ; `take(...)` : enregistre
 * un trade pris. Les trades doivent arriver dans l'ordre de leurs entrées. `unit = 'cycle'` (hedging) : la limite
 * « par jour » compte les cycles démarrés (un cycle = les trades d'un même `group`), pas les trades.
 */
export function moneyGate(rules: MoneyRule[] | undefined, symbol: string, cost: number, unit: 'trade' | 'cycle' = 'trade') {
  const on = (rules ?? []).filter((r) => r.on)
  if (!on.length) return null
  const pip = pipSize(symbol), pt = isForex(symbol) ? pip : 1
  const taken: Taken[] = []
  const money = (x: Taken, p: Record<string, number>) => {
    const c = tradeCalc(symbol, x.price, x.exit!.price, p.lot * x.lot, { ...DERIV_FEES, commission_value: p.comm > 0 ? p.comm : DERIV_FEES.commission_value })
    return x.side === 'up' ? c.netBuy : c.netSell
  }
  return {
    /** barTime = ouverture de la bougie du signal ; at = sa clôture (moment de l'entrée) */
    check(barTime: number, at: number): string | null {
      const d0 = Math.floor(at / 86400) * 86400
      for (const r of on) {
        const p = q(r)
        if (r.kind === 'hours') {
          const m = (at - d0) / 60
          const inside = p.deb <= p.fin ? m >= p.deb && m < p.fin : m >= p.deb || m < p.fin
          if (!inside) return `Money management : hors de la tranche ${hhmm(p.deb)}–${hhmm(p.fin)} (UTC)`
        } else if (r.kind === 'trades') {
          const today = taken.filter((x) => x.at >= d0)
          // un trade principal et ses hedges (loss optimisation), ou un cycle de hedging, comptent pour un
          const n = new Set(today.map((x, k) => x.group ?? `t${k}`)).size
          if (n >= p.max) return `Money management : ${n} ${unit}${n > 1 ? 's' : ''} déjà ${unit === 'cycle' ? 'démarré' : 'pris'}${n > 1 ? 's' : ''} aujourd'hui (max ${p.max})`
        } else {
          // fermetures connues à la clôture de la bougie du signal
          const known = taken.filter((x) => x.exit && x.exit.time <= barTime)
          const today = known.filter((x) => x.exit!.time >= d0)
          if (!p.mode) {
            const pts = today.reduce((a, x) => a + ((x.exit!.pips - cost) * x.lot * pip) / pt, 0)
            if (-pts >= p.value) return `Money management : perte du jour ${fr(pts, 1)} pts (limite ${fr(p.value)} pts)`
          } else {
            const before = known.filter((x) => x.exit!.time < d0).reduce((a, x) => a + money(x, p), 0)
            const usd = today.reduce((a, x) => a + money(x, p), 0), base = p.solde + before
            const pct = base > 0 ? (100 * usd) / base : -Infinity
            if (-pct >= p.value) return `Money management : perte du jour ${fr(pct)} % (limite ${fr(p.value)} %)`
          }
        }
      }
      return null
    },
    take(at: number, x: { price: number; side: 'up' | 'down'; lot?: number; exit?: { time: number; price: number; pips: number } }, group?: number) {
      taken.push({ at, price: x.price, side: x.side, lot: x.lot ?? 1, group, exit: x.exit })
    },
  }
}
