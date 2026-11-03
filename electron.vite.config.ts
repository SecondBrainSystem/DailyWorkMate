import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    resolve: {
      alias: {
        // Its package.json names a `module` file that is not published; use the headless ES build.
        '@xterm/headless': resolve(__dirname, 'node_modules/@xterm/headless/lib-headless/xterm-headless.mjs')
      }
    },
    plugins: [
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
