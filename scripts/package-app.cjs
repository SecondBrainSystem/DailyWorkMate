const path = require('node:path')
const packageCompanion = require('./package-companion.cjs')

module.exports = async context => {
  await packageCompanion(context)
  if (context.electronPlatformName !== 'win32') return
  // Use Electron's standalone resource editor. electron-builder's combined signing
  // tools archive contains macOS symlinks that require extra Windows privileges.
  const { rcedit } = await import('rcedit')
  const info = context.packager.appInfo
  const file = path.join(context.appOutDir, info.productFilename + '.exe'), details = {
    icon: path.resolve(__dirname, '../build/icon.ico'),
    'file-version': info.version,
    'product-version': info.version,
    'version-string': {
      ProductName: info.productName, FileDescription: info.description,
      CompanyName: 'DailyWorkMate contributors', LegalCopyright: info.copyright,
      InternalName: info.productFilename, OriginalFilename: info.productFilename + '.exe',
    },
    'requested-execution-level': 'asInvoker',
  }
  // A virus scanner can still hold the file that was just written ("Unable to commit changes").
  for (let attempt = 1; ; attempt++) {
    try { return await rcedit(file, details) }
    catch (error) {
      if (attempt === 5) throw error
      console.log(`  • ${path.basename(file)} is in use, trying again (${attempt}/4)`)
      await new Promise(resolve => setTimeout(resolve, attempt * 2000))
    }
  }
}
