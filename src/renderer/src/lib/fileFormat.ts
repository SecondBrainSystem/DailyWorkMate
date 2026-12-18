export function fileSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = Math.max(0, bytes), unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return (unit && value < 10 ? value.toFixed(1) : String(Math.round(value))) + ' ' + units[unit]
}
/** `rwxr-xr-x` for the permission bits of a Unix file mode. */
export const modeText = (mode: number) => [6, 3, 0].map(shift => {
  const bits = mode >> shift
  return (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + (bits & 1 ? 'x' : '-')
}).join('')
