// Onglet « News » : calendrier économique (collecté par le collecteur depuis Forex Factory, semaine en cours).

import { useEffect, useState } from 'react'
import { api, type NewsEvent, type NewsImpact, type NewsList, type NewsPrefs } from './api'

const IMPACT_LABEL: Record<string, string> = { high: 'fort', medium: 'moyen', low: 'faible', holiday: 'férié' }
const IMPACT_COLOR: Record<string, string> = { high: '#ef5350', medium: '#ffa726', low: '#9598a1', holiday: '#9598a1' }

function countdown(s: number): string {
  if (s < 60) return 'maintenant'
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60)
  return d ? `dans ${d} j ${h} h` : h ? `dans ${h} h ${String(m).padStart(2, '0')}` : `dans ${m} min`
}

interface Props { symbol: string; prefs: NewsPrefs; onPrefs: (p: NewsPrefs) => void }

export default function NewsTab({ symbol, prefs, onPrefs }: Props) {
  const [data, setData] = useState<NewsList | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    let stop = false
    const load = () => api.news({ symbol: prefs.scope === 'symbol' ? symbol : undefined, impact: prefs.impact,
      start: Math.floor(Date.now() / 1000) - 2 * 86400 })
      .then((d) => { if (!stop) { setData(d); setErr(null) } }).catch((e) => { if (!stop) setErr(String(e)) })
    load()
    const a = window.setInterval(load, 5 * 60_000), b = window.setInterval(() => setNow(Date.now() / 1000), 30_000)
    return () => { stop = true; window.clearInterval(a); window.clearInterval(b) }
  }, [symbol, prefs.scope, prefs.impact])

  const events = data?.events ?? []
  const next = events.find((e) => e.time >= now - 60)
  const days = new Map<string, NewsEvent[]>()
  for (const e of events) {
    const k = new Date(e.time * 1000).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })
    days.set(k, [...(days.get(k) ?? []), e])
  }
  return (
    <>
      <div className="tb-params">
        <label><span>Devises</span>
          <select value={prefs.scope} onChange={(e) => onPrefs({ ...prefs, scope: e.target.value as NewsPrefs['scope'] })}>
            <option value="symbol">de l’actif affiché{data?.currencies && prefs.scope === 'symbol' ? ` (${data.currencies.join(', ') || 'aucune'})` : ''}</option>
            <option value="all">toutes</option>
          </select></label>
        <label><span>Impact minimum</span>
          <select value={prefs.impact} onChange={(e) => onPrefs({ ...prefs, impact: e.target.value as NewsImpact })}>
            <option value="high">fort</option><option value="medium">moyen</option><option value="low">faible (tout)</option>
          </select></label>
        <label><span>Sur le graphique</span>
          <input type="checkbox" checked={prefs.show} onChange={(e) => onPrefs({ ...prefs, show: e.target.checked })} /></label>
      </div>
      <p className="muted small">
        Bandes verticales sur le graphique : rouge = impact fort, orange = moyen ; survol d’une bougie = détail dans la légende.
        Source : calendrier Forex Factory (semaine en cours, mis à jour toutes les heures), heures en heure locale.
        La valeur publiée n’est pas fournie par la source.
        {data?.updated_at ? ` Dernière mise à jour : ${new Date(data.updated_at * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}.` : ''}
      </p>
      {err && <p className="down small">{err}</p>}
      {next && (
        <div className="tb-card">
          <span className="muted small">Prochaine annonce</span><br />
          <strong className={`news-${next.impact}`}>{next.currency} · {next.title}</strong>{' '}
          <span>{countdown(next.time - now)}</span>
        </div>
      )}
      {data && events.length === 0 && <p className="muted">Aucune annonce pour ces critères (la source ne couvre que la semaine en cours).</p>}
      {[...days.entries()].map(([day, list]) => (
        <div key={day}>
          <div className="news-day">{day}</div>
          {list.map((e) => (
            <div key={e.id} className={`news-row ${e.time < now - 60 ? 'past' : ''}`}>
              <span>{new Date(e.time * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}
                {e.time >= now - 60 && e.time - now < 86400 ? <small className="muted"> {countdown(e.time - now)}</small> : null}</span>
              <span><i className="news-dot" style={{ background: IMPACT_COLOR[e.impact] }} title={`impact ${IMPACT_LABEL[e.impact]}`} />{e.currency}</span>
              <span>{e.title}
                {e.forecast || e.previous || e.actual
                  ? <small className="muted"> · prévu {e.forecast ?? '—'} · précédent {e.previous ?? '—'}{e.actual ? ` · publié ${e.actual}` : ''}</small> : null}</span>
            </div>
          ))}
        </div>
      ))}
    </>
  )
}
