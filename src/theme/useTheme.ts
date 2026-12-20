import { useCallback, useEffect, useState } from 'react'
import {
  readThemePreference,
  resolveTheme,
  writeThemePreference,
  type ResolvedTheme,
  type ThemePreference,
  type ThemeStorage,
} from './theme'

export interface UseThemeOptions {
  /** Demo sessions must not persist a preference outside the current page. */
  persist: boolean
  storage?: ThemeStorage
}

export interface ThemeController {
  preference: ThemePreference
  resolved: ResolvedTheme
  setPreference: (preference: ThemePreference) => void
}

function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function useTheme({ persist, storage }: UseThemeOptions): ThemeController {
  const effectiveStorage = persist ? storage : undefined
  const [preference, setPreferenceState] = useState<ThemePreference>(() =>
    persist ? readThemePreference(effectiveStorage) : 'system',
  )
  const [systemDark, setSystemDark] = useState(systemPrefersDark)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches)
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange)
      return () => media.removeEventListener('change', onChange)
    }
    media.addListener(onChange)
    return () => media.removeListener(onChange)
  }, [])

  const resolved = resolveTheme(preference, systemDark)

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.dataset.theme = resolved
    document.documentElement.style.colorScheme = resolved
  }, [resolved])

  useEffect(() => {
    if (persist) writeThemePreference(effectiveStorage, preference)
  }, [effectiveStorage, persist, preference])

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next)
  }, [])

  return { preference, resolved, setPreference }
}
