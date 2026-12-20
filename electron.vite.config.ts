import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

/**
 * ssh2 loads two optional native modules inside try/catch. They are not shipped, and the bundler cannot keep
 * them optional, so their `require` becomes null here: ssh2 then uses Node's own crypto.
 */
const ssh2WithoutNativeCode = {
  name: 'ssh2-without-native-code',
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    const native = /[\\/]ssh2[\\/]lib[\\/]protocol[\\/](constants|crypto)\.js$/.exec(id)
    if (!native) return undefined
    const call = native[1] === 'crypto' ? "require('./crypto/build/Release/sshcrypto.node')" : "require('cpu-features')"
    if (!code.includes(call)) throw new Error('ssh2 no longer loads ' + call + '; update electron.vite.config.ts')
    return { code: code.replace(call, 'null'), map: null }
  }
}

export default defineConfig({
  main: {
    resolve: {
      alias: {
        // Its package.json names a `module` file that is not published; use the headless ES build.
        '@xterm/headless': resolve(__dirname, 'node_modules/@xterm/headless/lib-headless/xterm-headless.mjs')
      }
    },
    plugins: [
      ssh2WithoutNativeCode,
      externalizeDepsPlugin({
        exclude: [
          'axios',
          '@koa/router',
          'koa',
          'koa-bodyparser',
          'koa-router',
          'eventsource-parser',
          'js-sha3',
          'mime-types',
          'ssh2',
          'zstd-codec',
          'electron-store',
          'unified',
          'remark-parse',
          'remark-gfm',
          'electron-updater',
          // Terminal mirrors in the main process and the terminal host; node_modules is not packaged.
          '@xterm/headless',
          // Terminal tools served to OpenCode chat turns over MCP.
          '@modelcontextprotocol/sdk'
        ]
      })
    ],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          terminalHost: resolve(__dirname, 'src/main/terminal/entry.ts')
        },
        output: {
          format: 'cjs'
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html')
        }
      }
    },
    plugins: [react()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        // Matches tsconfig paths; needed once shared modules are imported as values, not just types.
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    server: {
      host: '0.0.0.0',
      port: 5173
    }
  }
})
