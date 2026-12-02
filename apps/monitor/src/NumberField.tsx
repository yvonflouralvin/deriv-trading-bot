// Champ numérique qui laisse taper librement (« 0 », « 0, », « 0.5 », vide…) et ne transmet
// la valeur que lorsqu'elle est valide. Un <input type=number> contrôlé par un nombre empêche
// de saisir « 0.5 » quand l'étape intermédiaire « 0 » est refusée.

import { useState } from 'react'

interface Props {
  value: number | null
  onChange: (v: number | null) => void
  min?: number
  max?: number
  step?: number | 'any'
  allowEmpty?: boolean
  placeholder?: string
  title?: string
}

export default function NumberField({ value, onChange, min, max, step = 'any', allowEmpty, placeholder, title }: Props) {
  const [draft, setDraft] = useState('')
  const [focused, setFocused] = useState(false)
  // hors saisie, on affiche la valeur reçue ; pendant la saisie, le texte tapé
  const external = value == null ? '' : String(value)
  const parse = (txt: string) => {
    const t = txt.trim().replace(',', '.')
    if (t === '') return allowEmpty ? null : undefined
    const v = Number(t)
    if (!Number.isFinite(v) || (min != null && v < min) || (max != null && v > max)) return undefined
    return v
  }
  const shown = focused ? draft : external
  const bad = focused && parse(draft) === undefined
  return (
    <input
      type="text" inputMode="decimal" className={bad ? 'invalid' : ''} value={shown} placeholder={placeholder} title={title}
      data-step={step}
      onFocus={() => { setDraft(external); setFocused(true) }}
      onBlur={() => setFocused(false)}
      onChange={(e) => {
        setDraft(e.target.value)
        const v = parse(e.target.value)
        if (v !== undefined) onChange(v)
      }}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
        e.preventDefault()
        const cur = parse(shown) ?? value ?? 0
        const st = typeof step === 'number' ? step : 1
        let v = Math.round((cur + (e.key === 'ArrowUp' ? st : -st)) * 1e8) / 1e8
        if (min != null) v = Math.max(min, v)
        if (max != null) v = Math.min(max, v)
        setDraft(String(v)); onChange(v)
      }}
    />
  )
}
