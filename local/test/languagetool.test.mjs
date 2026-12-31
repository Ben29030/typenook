import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadConfig } from '../lib/config.mjs'
import { LanguageTool } from '../lib/languagetool.mjs'
import { openProjects, sandbox, startServer, until } from './helfer.mjs'

const { languagetool } = loadConfig()
const installed = !!(await new LanguageTool({ languagetool }).java())
const skip = installed ? false : 'Zusatzpaket LanguageTool nicht vorhanden'
const GERMAN = [{ text: 'Er hat den Fehler nicht ' }, { markup: '\\emph{', interpretAs: '' }, { text: 'gesehn' }, { markup: '}' }, { text: ' und fährt nach hause.' }]
const ENGLISH = [{ text: 'This is a apple that we recieve tomorrow.' }]
const plain = annotation => annotation.map(s => s.text ?? s.markup).join('')

async function setup(t, more) {
  const config = { ...(await sandbox(t)), ...more }
  const { projects, project } = await openProjects(config, { 'main.tex': 'x' }, 'Arbeit ü')
  const tool = new LanguageTool(config)
  const web = await startServer(t, config, projects, null, undefined, { languagetool: tool })
  const check = (language, annotation) => web.call('POST', `/project/${project.id}/languagetool/check`, { language, annotation })
  return { config, projects, tool, web, check }
}
const portOf = tool => Number(tool.child.spawnargs.at(-1))
const answers = (host, port) => fetch(`http://${host}:${port}/v2/healthcheck`, { signal: AbortSignal.timeout(3000) }).then(() => true, () => false)

test('LanguageTool: Ohne Zusatzpaket und für andere Sprachen antwortet der Dienst mit 400 und startet nichts', async t => {
  const without = await setup(t)
  assert.equal((await without.check('de', GERMAN)).status, 400)
  assert.equal(without.tool.child, undefined)
  const { check, tool } = await setup(t, { languagetool })
  assert.equal((await check('fr', GERMAN)).status, 400)
  assert.equal((await check('constructor', GERMAN)).status, 400)
  assert.equal((await check('de', [{ text: 'x'.repeat(20_001) }])).status, 400)
  assert.equal((await check('de', [{ text: 5 }])).status, 400)
  assert.equal(tool.child, undefined)
})

test('LanguageTool: findet deutsche und englische Fehler, nur auf 127.0.0.1, ohne Text zu protokollieren, und endet mit dem Dienst', { skip }, async t => {
  // Das Paket liegt in einem Ordner mit Umlaut und Leerzeichen, wie es unter Windows vorkommt.
  const printed = []
  for (const name of ['log', 'error', 'warn']) t.mock.method(console, name, (...args) => printed.push(args.join(' ')))
  const folder = path.join((await sandbox(t)).home, 'Zusatz päket')
  await fs.cp(languagetool, folder, { recursive: true, mode: fs.constants.COPYFILE_FICLONE })
  const { config, tool, web, check } = await setup(t, { languagetool: folder })
  // Mehrere Absätze gleichzeitig starten es nur einmal.
  const [german, english] = await Promise.all([check('de', GERMAN), check('en_US', ENGLISH)])
  assert.deepEqual([german.status, english.status], [200, 200])
  const found = async (response, annotation) =>
    (await response.json()).matches.map(({ offset, length, replacements }) => [plain(annotation).slice(offset, offset + length), replacements[0]])
  const de = await found(german, GERMAN)
  assert.ok(de.some(([wrong]) => wrong === 'gesehn') && de.some(([wrong, right]) => /hause/.test(wrong) && /Hause/.test(right)), JSON.stringify(de))
  const en = await found(english, ENGLISH)
  assert.ok(en.some(([wrong, right]) => wrong === 'a' && right === 'an') && en.some(([wrong, right]) => wrong === 'recieve' && right === 'receive'), JSON.stringify(en))

  const port = portOf(tool)
  assert.ok(await answers('127.0.0.1', port))
  const others = Object.values(os.networkInterfaces()).flat().filter(a => !a.internal && a.family === 'IPv4').map(a => a.address)
  for (const host of [...others, '[::1]']) assert.equal(await answers(host, port), false, 'von außen erreichbar')

  assert.deepEqual(printed.filter(line => /LanguageTool|gesehn|recieve/.test(line)), [])
  for (const entry of await fs.readdir(config.home, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.doesNotMatch(await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8'), /gesehn|recieve/)
  }
  const { child } = tool
  await web.server.close()
  assert.equal(child.exitCode, 0)
  assert.equal(await answers('127.0.0.1', port), false)
})

test('LanguageTool: endet nach einer Pause und startet bei Bedarf neu, ein Absturz ist kein Dauerzustand', { skip }, async t => {
  const tool = new LanguageTool({ languagetool }, { idle: 300 })
  t.after(() => tool.stop())
  const request = { language: 'en', annotation: ENGLISH }
  await tool.check(request)
  const { child } = tool
  await until(() => child.exitCode !== null, 'beendet nach der Pause')
  tool.idle = 60_000
  assert.ok((await tool.check(request)).matches.length)
  assert.notEqual(tool.child, child)
  tool.child.kill('SIGKILL')
  await until(() => !tool.child, 'Absturz bemerkt')
  assert.ok((await tool.check(request)).matches.length)
})

test('LanguageTool: endet auch, wenn Typenook hart beendet wird', { skip }, async () => {
  const script = `
    import { LanguageTool } from ${JSON.stringify(new URL('../lib/languagetool.mjs', import.meta.url).href)}
    const tool = new LanguageTool({ languagetool: ${JSON.stringify(languagetool)} })
    await tool.check({ language: 'en', annotation: [{ text: 'Hello.' }] })
    console.log(tool.child.spawnargs.at(-1))
    setInterval(() => {}, 1000)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  const port = Number(await new Promise(resolve => child.stdout.once('data', resolve)))
  assert.ok(await answers('127.0.0.1', port))
  child.kill('SIGKILL')
  await until(async () => !(await answers('127.0.0.1', port)), 'LanguageTool beendet')
})
