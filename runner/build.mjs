import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const runnerDir = path.dirname(fileURLToPath(import.meta.url))
const frontendDir = path.resolve(runnerDir, '../frontend')
const require = createRequire(path.join(frontendDir, 'package.json'))

async function main() {
  const { build } = await import(pathToFileURL(require.resolve('vite')).href)
  await build({
    configFile: false,
    root: frontendDir,
    logLevel: 'info',
    build: {
      ssr: path.join(runnerDir, 'runner.ts'),
      target: 'node22',
      outDir: path.join(runnerDir, 'dist'),
      emptyOutDir: true,
      minify: false,
      rollupOptions: {
        output: {
          format: 'es',
          entryFileNames: 'reader-ai-runner.mjs',
          codeSplitting: false,
        },
      },
    },
  })
  console.log('Built runner/dist/reader-ai-runner.mjs')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
