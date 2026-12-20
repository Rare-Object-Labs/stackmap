import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useTheme } from './useTheme'
import type { ThemeStorage } from './theme'

const storage = (initial: string | null = null) => ({
  getItem: vi.fn(() => initial),
  setItem: vi.fn(),
})

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.theme
  document.documentElement.style.colorScheme = ''
})

describe('useTheme', () => {
  it('applies the stored preference to the document and persists changes', async () => {
    const target = storage('dark')
    const { result } = renderHook(() => useTheme({ persist: true, storage: target }))

    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    expect(document.documentElement.style.colorScheme).toBe('dark')

    result.current.setPreference('light')

    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'))
    expect(target.setItem).toHaveBeenCalledWith('stackmap.theme', 'light')
  })

  it('does not read or write storage in demo mode', async () => {
    const target: ThemeStorage = { getItem: vi.fn(() => 'dark'), setItem: vi.fn() }
    const { result } = renderHook(() => useTheme({ persist: false, storage: target }))

    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'))
    expect(target.getItem).not.toHaveBeenCalled()
    expect(target.setItem).not.toHaveBeenCalled()

    result.current.setPreference('dark')
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    expect(target.setItem).not.toHaveBeenCalled()
  })
})
