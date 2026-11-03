import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { IpcChannels } from '../ipc/channels'
import { DEFAULT_RECOGNITION_WORDS, type RecognitionEvent } from '../../shared/recognition'
import type { LocalRecognitionService } from './localRecognition'

/**
 * Live recognition IPC for the main window only. `words` supplies the hot words for each new session (read from the
 * settings then, so an edited list applies to the next utterance). Returns a function that removes the handlers.
 */
export function registerRecognitionHandlers(window: BrowserWindow, service: LocalRecognitionService, closing: () => boolean = () => false,
  words: () => Promise<readonly string[]> = async () => DEFAULT_RECOGNITION_WORDS): () => void {
  const channels = IpcChannels.RECOGNITION
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) => event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
  const forward = (event: RecognitionEvent) => { if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channels.event, event) }
  const session = (value: unknown) => {
    if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/.test(value)) throw new Error('Invalid recognition session')
    return value
  }
  const operations: Record<'prepare' | 'start' | 'finish' | 'cancel', (...args: unknown[]) => unknown> = {
    prepare: () => service.prepare(),
    start: async sampleRate => service.start(Number(sampleRate), forward, await words().catch(error => { console.error('[Recognition] words:', error); return DEFAULT_RECOGNITION_WORDS })),
    finish: id => service.finish(session(id)),
    cancel: id => service.cancel(session(id)),
  }
  for (const [name, operation] of Object.entries(operations)) {
    const channel = channels[name as keyof typeof operations]
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (!trusted(event)) throw new Error('Untrusted recognition request')
      if (closing()) throw new Error('软件正在退出。 / The application is quitting.')
      try { return await operation(...args) }
      catch (error) { const message = error instanceof Error ? error.message : 'Recognition failed'; console.error('[Recognition] ' + name + ': ' + message); throw new Error(message) }
    })
  }
  const audio = (event: IpcMainEvent, id: unknown, samples: unknown) => {
    if (!trusted(event) || typeof id !== 'string') return
    try { service.audio(id, samples as Float32Array) }
    catch (error) { console.error('[Recognition] audio:', error instanceof Error ? error.message : error) }
  }
  ipcMain.removeAllListeners(channels.audio)
  ipcMain.on(channels.audio, audio)
  return () => {
    for (const name of Object.keys(operations)) ipcMain.removeHandler(channels[name as keyof typeof operations])
    ipcMain.removeListener(channels.audio, audio)
  }
}
