import { describe, expect, it, vi } from 'vitest'
import {
  THEME_STORAGE_KEY,
  isThemePreference,
  readThemePreference,
  resolveTheme,
  writeThemePreference,
  type ThemeStorage,
} from './theme'

function storage(value: string | null = null) {
  return {
    getItem: vi.fn<(key: string) => string | null>(() => value),
    setItem: vi.fn<(key: string, value: string) => void>(),
  } satisfies ThemeStorage
}

describe('theme preference', () => {
  it('resolves explicit and system preferences', () => {
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('dark', false)).toBe('dark')
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
  })

  it('accepts only supported preferences and defaults invalid storage to system', () => {
    expect(isThemePreference('system')).toBe(true)
    expect(isThemePreference('light')).toBe(true)
    expect(isThemePreference('dark')).toBe(true)
    expect(isThemePreference('sepia')).toBe(false)
    expect(isThemePreference(undefined)).toBe(false)
    expect(readThemePreference(storage('dark'))).toBe('dark')
    expect(readThemePreference(storage('sepia'))).toBe('system')
    expect(readThemePreference(undefined)).toBe('system')
  })

  it('survives unavailable storage without breaking theme switching', () => {
    const blocked: ThemeStorage = {
      getItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('blocked') },
    }
    expect(readThemePreference(blocked)).toBe('system')
    expect(() => writeThemePreference(blocked, 'dark')).not.toThrow()
  })

  it('writes the preference under the documented key', () => {
    const target = storage()
    writeThemePreference(target, 'dark')
    expect(target.setItem).toHaveBeenCalledWith(THEME_STORAGE_KEY, 'dark')
  })
})
