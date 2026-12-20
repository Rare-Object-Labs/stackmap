import type { AppProps } from '../App'
import { repository } from '../data/httpRepository'
import { serverBackupClient } from '../data/serverBackup'
import { DiscoveryPanel } from '../components/DiscoveryPanel'
import type { ThemeStorage } from '../theme/theme'

function browserThemeStorage(): ThemeStorage | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

export const appProps: AppProps = {
  repository,
  backupClient: serverBackupClient,
  mode: 'production',
  DiscoveryPanel,
  themeStorage: browserThemeStorage(),
}
