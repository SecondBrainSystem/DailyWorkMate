/** Refit after both container and font/device-scale geometry changes settle.
 * xterm can update its cell size after our host resize callback has already run. */
export function observeTerminalLayout(host: HTMLElement, resize: () => void): () => void {
  let frame = 0
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => { frame = 0; resize() })
  })
  observer.observe(host)
  const screen = host.querySelector('.xterm-screen')
  if (screen) observer.observe(screen)
  return () => { observer.disconnect(); cancelAnimationFrame(frame) }
}

/** Windows shells run through the bundled ConPTY (1.23), which wraps its own copy of the screen again after a
 * resize. xterm has to wrap the same way, which a build number from 21376 on tells it, and has to be moved to the
 * row ConPTY ends up on (see terminalReflow): otherwise long lines are cut and prompts land on older output. */
export const windowsPtyOptions = typeof navigator !== 'undefined' && /Windows/.test(navigator.userAgent)
  ? { windowsPty: { backend: 'conpty' as const, buildNumber: 26100 } } : {}
