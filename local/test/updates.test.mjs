import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkFormat } from '../lib/format.mjs'
import { signedUpdate } from '../lib/update-bauen.mjs'
import { compare, publicKey, Updates } from '../lib/updates.mjs'
import { writeZip } from '../lib/zip.mjs'
import { sandbox, until } from './helfer.mjs'

const local = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const { publicKey: open, privateKey: secret } = generateKeyPairSync('ed25519')

const appZip = (version, { mindestens = '0.5.0', start = '', more = [] } = {}) =>
  writeZip([
    { path: 'local/version.json', bytes: Buffer.from(JSON.stringify({ version, mindestens, format: 1 })) },
    { path: 'local/start.mjs', bytes: Buffer.from(start) },
    { path: 'local/ü/tief.txt', bytes: Buffer.from(version) },
    ...more,
  ])

async function setup(t, version = '0.5.0', options = {}) {
  const config = await sandbox(t)
  config.programm = path.join(config.home, 'programm')
  config.app = path.join(config.programm, `app-${version}`)
  await fs.mkdir(path.join(config.app, 'local'), { recursive: true })
  await fs.writeFile(path.join(config.programm, 'aktuell.txt'), `app-${version}\n`)
  const updates = new Updates(config, { key: open, app: { version, format: 1 }, ...options })
  const file = path.join(config.home, 'update.zip')
  const install = async bytes => {
    await fs.writeFile(file, bytes)
    return updates.install(file)
  }
  const state = async () => [(await fs.readFile(path.join(config.programm, 'aktuell.txt'), 'utf8')).trim(), (await fs.readdir(config.programm)).filter(n => n !== 'aktuell.txt').sort()]
  return { config, updates, install, state }
}
const update = async (version, options, key = secret) => (await signedUpdate(await appZip(version, options), key)).bytes

test('Update: gilt ab dem nächsten Start, die vorige Fassung bleibt für den Rückweg', async t => {
  const { config, install, state } = await setup(t)
  assert.equal((await install(await update('0.5.1'))).bereit, '0.5.1')
  assert.deepEqual(await state(), ['app-0.5.1', ['app-0.5.0', 'app-0.5.1']])
  assert.equal(await fs.readFile(path.join(config.programm, 'app-0.5.1', 'local', 'ü', 'tief.txt'), 'utf8'), '0.5.1')

  const next = new Updates({ ...config, app: path.join(config.programm, 'app-0.5.1') }, { key: open, app: { version: '0.5.1' } })
  assert.equal((await next.status()).vorige, '0.5.0')
  assert.equal((await next.back()).bereit, '0.5.0')
  assert.equal((await state())[0], 'app-0.5.0')
  // Danach lässt sich dasselbe Update noch einmal einspielen.
  await install(await update('0.5.1'))
  assert.deepEqual(await state(), ['app-0.5.1', ['app-0.5.0', 'app-0.5.1']])

  await fs.writeFile(path.join(config.home, 'u2.zip'), await update('0.6.0'))
  await next.install(path.join(config.home, 'u2.zip'))
  assert.deepEqual(await state(), ['app-0.6.0', ['app-0.5.1', 'app-0.6.0']])
})

test('Update: Verändertes, Abgeschnittenes, Fremdes, Älteres und Unpassendes ändert nichts', async t => {
  const { install, state } = await setup(t, '0.5.2')
  const before = await state()
  const good = await update('0.6.0')
  const broken = /kein unverändertes Update/
  for (const at of [good.indexOf('0.6.0'), good.indexOf('update.sig') + 12, good.indexOf('app.zip') + 200]) {
    const changed = Buffer.from(good)
    changed[at] ^= 1
    await assert.rejects(install(changed), broken)
  }
  await assert.rejects(install(good.subarray(0, good.length - 100)), broken)
  await assert.rejects(install(Buffer.from('Text')), broken)
  await assert.rejects(install(await appZip('0.6.0')), broken)
  await assert.rejects(install(await update('0.6.0', {}, generateKeyPairSync('ed25519').privateKey)), broken)
  // Auch mit gültiger Unterschrift darf nichts neben den eigenen Ordner geraten.
  for (const name of ['../x', 'local/../../x', '/x', 'C:/x', 'a//b']) await assert.rejects(install(await update('0.6.0', { more: [{ path: name, bytes: Buffer.from('x') }] })), broken, name)
  await assert.rejects(install(await update('0.5.2')), /Installiert ist schon 0\.5\.2/)
  await assert.rejects(install(await update('0.5.1')), /Installiert ist schon 0\.5\.2/)
  await assert.rejects(install(await update('0.6.0', { mindestens: '0.5.3' })), /volle Paket/)
  await assert.rejects(install(await update('0.6.0', { start: 'process.exit(1)' })), /startet auf diesem Rechner nicht/)
  assert.deepEqual(await state(), before)
})

test('Update: Ohne Paket oder ohne Schlüssel geht es nicht', async t => {
  const { config, install } = await setup(t, '0.5.0', { key: null })
  await assert.rejects(install(await update('0.6.0')), /noch keine Updates/)
  const loose = new Updates({ ...config, programm: undefined })
  assert.equal((await loose.status()).moeglich, false)
  await assert.rejects(loose.back(), /nur im fertigen Paket/)
  assert.equal(publicKey('# nur ein Hinweis\n'), undefined)
  const { x } = open.export({ format: 'jwk' })
  assert.ok(publicKey(`# Hinweis\r\n${x}\r\n`).equals(open))
  assert.deepEqual(['1.10.0', '1.9.9', '1.9.10'].sort(compare), ['1.9.9', '1.9.10', '1.10.0'])
})

// Fassungen zum Starten: schreiben ihre Version, statt Typenook zu laden.
async function programm(t, versions) {
  const { config } = await setup(t)
  const dir = config.programm
  await fs.rm(config.app, { recursive: true })
  await fs.copyFile(path.join(local, 'paket', 'starter.mjs'), path.join(dir, 'starter.mjs')).catch(async error => {
    // Im fertigen Paket liegt er zwei Ordner höher.
    if (error.code !== 'ENOENT') throw error
    await fs.copyFile(path.join(process.env.TYPENOOK_BEFEHLE || path.join(local, '..', '..'), 'starter.mjs'), path.join(dir, 'starter.mjs'))
  })
  for (const [version, code] of Object.entries(versions)) {
    await fs.mkdir(path.join(dir, `app-${version}`, 'local'), { recursive: true })
    for (const name of ['start.mjs', 'kompilieren.mjs']) await fs.writeFile(path.join(dir, `app-${version}`, 'local', name), code ?? `console.log('${version}', process.env.TYPENOOK_PROGRAMM === ${JSON.stringify(dir)}, ...process.argv.slice(2))`)
  }
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(dir, 'starter.mjs'), ...args], { encoding: 'utf8' })
    return { status, out: stdout.trim(), err: stderr }
  }
  const current = value => (value === undefined ? fs.readFile(path.join(dir, 'aktuell.txt'), 'utf8').then(s => s.trim()) : fs.writeFile(path.join(dir, 'aktuell.txt'), value))
  return { dir, run, current }
}

test('Starter: nimmt die eingerichtete Fassung und weicht auf eine startfähige aus', async t => {
  const { dir, run, current } = await programm(t, { '0.5.0': undefined, '0.10.0': undefined, '0.9.0': undefined })
  await current('app-0.9.0\n')
  assert.equal(run('start').out, '0.9.0 true')
  assert.equal(run('kompilieren', 'C:\\Mein Ordner').out, '0.9.0 true C:\\Mein Ordner')
  assert.equal(run('unsinn').status, 2)
  await fs.rm(path.join(dir, 'app-0.9.0', 'local', 'start.mjs'))
  const fallback = run('start')
  assert.equal(fallback.out, '0.10.0 true')
  assert.match(fallback.err, /app-0\.9\.0 ist unvollständig/)
  assert.equal(await current(), 'app-0.10.0')
  await current('../../boese')
  assert.equal(run('start').out, '0.10.0 true')
  await fs.rm(path.join(dir, 'aktuell.txt'))
  assert.equal(run('start').out, '0.10.0 true')
})

test('Mac: Updates liegen neben Typenook.app, und ein neues Typenook.app gilt vor älteren Updates', async t => {
  const { config } = await setup(t)
  const programm = path.join(config.home, 'Typenook.app', 'Contents', 'Resources', 'programm')
  const ablage = path.join(config.home, 'System', 'Programm')
  const packed = async version => {
    await fs.rm(programm, { recursive: true, force: true })
    await fs.mkdir(path.join(programm, `app-${version}`, 'local'), { recursive: true })
    await fs.writeFile(path.join(programm, `app-${version}`, 'local', 'start.mjs'), `console.log('${version}', process.env.TYPENOOK_ABLAGE === ${JSON.stringify(ablage)})`)
    const source = path.join(local, 'paket', 'starter.mjs')
    await fs.copyFile(await fs.access(source).then(() => source, () => path.join(process.env.TYPENOOK_BEFEHLE || path.join(local, '..', '..'), 'starter.mjs')), path.join(programm, 'starter.mjs'))
  }
  const run = () => {
    const { stdout, stderr } = spawnSync(process.execPath, [path.join(programm, 'starter.mjs'), 'start'], { encoding: 'utf8', env: { ...process.env, ULTRALEAF_HOME: config.home, TYPENOOK_ABLAGE: '' } })
    assert.equal(stderr, '')
    return stdout.trim()
  }
  const updates = version => new Updates({ ...config, programm, ablage, app: path.join(programm, `app-${version}`) }, { key: open, app: { version, format: 1 }, probe: async () => true })
  const file = path.join(config.home, 'u.zip')
  await packed('0.5.0')
  assert.equal(run(), '0.5.0 true')
  const before = await fs.readdir(programm)
  await fs.writeFile(file, await update('0.6.0', { start: "console.log('0.6.0', true)" }))
  await updates('0.5.0').install(file)
  assert.deepEqual(await fs.readdir(programm), before)
  assert.equal(run(), '0.6.0 true')
  await updates('0.6.0').back()
  assert.equal(run(), '0.5.0 true')
  assert.equal(run(), '0.5.0 true')
  await packed('0.7.0')
  assert.equal(run(), '0.7.0 true')
  assert.equal(await fs.readFile(path.join(ablage, 'aktuell.txt'), 'utf8'), 'app-0.7.0\npaket app-0.7.0\n')
})

test('Update: Hartes Beenden an beliebiger Stelle lässt eine startfähige Fassung zurück', async t => {
  const { dir, run, current } = await programm(t, { '0.5.0': undefined })
  await current('app-0.5.0\n')
  const more = Array.from({ length: 400 }, (_, n) => ({ path: `local/viele/${n}.txt`, bytes: Buffer.alloc(2000, n) }))
  const file = path.join(dir, '..', 'u.zip')
  await fs.writeFile(file, await update('0.6.0', { more, start: "console.log('0.6.0 true')" }))
  const code = `
    import { createPublicKey } from 'node:crypto'
    const { Updates } = await import(${JSON.stringify(new URL('../lib/updates.mjs', import.meta.url).href)})
    const key = createPublicKey({ key: ${JSON.stringify(open.export({ format: 'jwk' }))}, format: 'jwk' })
    process.stdout.write('los')
    await new Updates({ programm: ${JSON.stringify(dir)}, app: '' }, { key, app: { version: '0.5.0' } }).install(${JSON.stringify(file)})
    process.stdout.write('fertig')`
  const seen = new Set()
  const attempt = async delay => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', part => (out += part))
    await until(() => out.startsWith('los'), 'Start')
    const begin = Date.now()
    if (delay !== undefined) setTimeout(() => child.kill('SIGKILL'), delay)
    await new Promise(resolve => child.on('close', resolve))
    const { status, out: version } = run('start')
    assert.equal(status, 0)
    assert.match(version, /^0\.(5|6)\.0 true$/)
    assert.equal(`app-${version.split(' ')[0]}`, await current())
    seen.add(version)
    await current('app-0.5.0\n')
    return Date.now() - begin
  }
  const whole = await attempt()
  for (let step = 0; step < 10; step++) await attempt((whole * step) / 10)
  assert.ok(seen.has('0.5.0 true') && seen.has('0.6.0 true'))
  // Reste der Abbrüche räumt das nächste vollständige Update weg.
  await attempt()
  assert.deepEqual((await fs.readdir(dir)).filter(n => n.startsWith('.')), [])
})

test('Datenformat: Eine ältere Fassung fasst neuere Daten nicht an', async t => {
  const config = await sandbox(t)
  await fs.mkdir(config.system, { recursive: true })
  const file = path.join(config.system, 'format.json')
  await checkFormat(config, { version: '0.5.0', format: 1 })
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { format: 1, version: '0.5.0' })
  await checkFormat(config, { version: '0.7.0', format: 2 })
  await assert.rejects(checkFormat(config, { version: '0.6.0', format: 1 }), /stammen aus Typenook 0\.7\.0/)
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { format: 2, version: '0.7.0' })
  // Der Dienst bricht ab, bevor er etwas anderes schreibt.
  const { status, stderr } = spawnSync(process.execPath, [path.join(local, 'start.mjs')], { encoding: 'utf8', env: { ...process.env, ULTRALEAF_HOME: config.home, ULTRALEAF_PORT: '1', ULTRALEAF_KEIN_BROWSER: '1' } })
  if (/Oberfläche fehlt/.test(stderr)) return
  assert.equal(status, 1)
  assert.match(stderr, /zu alt/)
  assert.deepEqual(await fs.readdir(config.home), ['System'])
})
