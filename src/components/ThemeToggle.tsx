import { THEME_PREFERENCES, type ThemePreference } from '../theme/theme'

interface Props {
  preference: ThemePreference
  onChange: (preference: ThemePreference) => void
}

const LABELS: Record<ThemePreference, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
}

export function ThemeToggle({ preference, onChange }: Props) {
  return (
    <label className="theme-toggle">
      <span>Theme</span>
      <select
        aria-label="Theme"
        value={preference}
        onChange={(event) => onChange(event.target.value as ThemePreference)}
      >
        {THEME_PREFERENCES.map((option) => (
          <option key={option} value={option}>{LABELS[option]}</option>
        ))}
      </select>
    </label>
  )
}
