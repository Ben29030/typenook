import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sandbox } from './helfer.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('Der Dienst lädt allein aus den Dateien des Pakets', async t => {
  const pack = await fs.readFile(path.join(root, 'scripts/pack-local'), 'utf8').catch(() => null)
  if (!pack) return t.skip('nur im Repository')
  const { home } = await sandbox(t)
  const shared = [...pack.match(/SHARED = \[([^\]]+)\]/)[1].matchAll(/"([^"]+)"/g)].map(m => m[1])
  for (const name of [...shared, 'local/lib', 'local/vendor', 'local/version.json']) await fs.cp(path.join(root, name), path.join(home, name), { recursive: true })
  for (const name of ['server.mjs', 'page.mjs', 'compile.mjs', '../../services/web/frontend/js/ide/log-parser/bib-log-parser.ts', '../../services/web/frontend/js/ide/log-parser/latex-log-parser.ts']) {
    const code = `await import(${JSON.stringify(pathToFileURL(path.join(home, 'local/lib', name)).href)})`
    const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
    assert.equal(status, 0, stderr)
  }
})
