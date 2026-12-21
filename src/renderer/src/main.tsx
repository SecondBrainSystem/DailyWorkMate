import { migrateRendererData } from './lib/brandMigration'

// The toolbar sits where the title bar was: macOS keeps its traffic lights at the top left, Windows its caption
// buttons at the top right, and Linux its own frame (src/main/window/chrome.ts).
document.documentElement.dataset.platform = /Mac/.test(navigator.userAgent) ? 'mac' : /Windows/.test(navigator.userAgent) ? 'windows' : 'linux'

void migrateRendererData(localStorage, indexedDB).then(() => import('./bootstrap')).catch(error => {
  console.error('[Migration] Could not restore existing settings or history:', error)
  const message = document.createElement('p')
  message.style.cssText = 'padding:32px;font:16px system-ui;white-space:pre-wrap'
  message.textContent = 'DailyWorkMate could not restore your existing data. Close the previous app and restart. Original data has been preserved.\n\n' + String(error)
  document.getElementById('root')?.replaceChildren(message)
})
