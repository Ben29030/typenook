import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { WINDOWS } from './config.mjs'
import { exists, readJson } from './files.mjs'

const exe = name => name + (WINDOWS ? '.exe' : '')
const ENGINES = ['luahbtex', 'pdftex']
const MAX_OUTPUT = 4 * 1024 * 1024

/** Beendet ein Programm samt allen Unterprozessen, latexmk startet TeX und Biber selbst. */
export function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (WINDOWS) {
    spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    }).on('error', () => child.kill())
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
}

const running = new Set()
export function killAll() {
  for (const child of running) killTree(child)
}

/** Startet ein Programm ohne Shell. Liefert { code, out, stopped, timedOut }. */
export function run(file, args, { cwd, env, timeout = 120_000, signal, input }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve({ code: null, out: '', stopped: true, timedOut: false })
    // Eigene Prozessgruppe, damit sich unter macOS alle Unterprozesse zusammen beenden lassen.
    const child = spawn(file, args, { cwd, env, detached: !WINDOWS, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    running.add(child)
    let out = ''
    let timedOut = false
    let stopped = false
    const collect = chunk => {
      if (out.length < MAX_OUTPUT) out += chunk
    }
    child.stdout.setEncoding('utf8').on('data', collect)
    child.stderr.setEncoding('utf8').on('data', collect)
    const stop = () => {
      stopped = true
      killTree(child)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeout)
    signal?.addEventListener('abort', stop, { once: true })
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      running.delete(child)
    }
    child.on('error', error => {
      done()
      reject(error)
    })
    child.on('close', code => {
      done()
      resolve({ code, out, stopped, timedOut })
    })
  })
}

/** Sucht TeX: zuerst im mitgelieferten Ordner, dann installiert. */
export async function findTex(config) {
  const portable = ['windows', 'universal-darwin'].map(arch => path.join(config.tex, 'bin', arch))
  const installed = [...(WINDOWS ? [] : ['/Library/TeX/texbin']), ...(process.env.PATH || '').split(path.delimiter)]
  for (const bin of [...portable, ...installed]) {
    if (path.isAbsolute(bin) && (await exists(path.join(bin, exe('latexmk'))))) {
      return new Tex(bin, portable.includes(bin), config)
    }
  }
  return null
}

export class Tex {
  constructor(bin, portable, config) {
    this.bin = bin
    this.portable = portable
    this.cache = path.join(config.system, 'tex-cache', createHash('sha1').update(bin).digest('hex').slice(0, 12))
    this.extraBin = path.join(this.cache, 'bin')
  }

  env(texDir) {
    const temp = path.join(this.cache, 'tmp')
    const system = WINDOWS ? [`${process.env.SystemRoot}\\System32`] : ['/usr/bin', '/bin']
    const env = { ...process.env }
    // Einstellungen anderer TeX- oder Perl-Installationen dürfen nicht hineinwirken.
    for (const key of Object.keys(env)) if (/^(path|texmf.*|texinputs|bibinputs|bstinputs|perl5?.*|par_.*|biber.*|latexmkrc.*)$/i.test(key)) delete env[key]
    return {
      ...env,
      ...(this.portable && { HOME: this.cache }),
      [WINDOWS ? 'Path' : 'PATH']: [this.extraBin, this.bin, ...system].join(path.delimiter),
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      TEXMFVAR: path.join(this.cache, 'texmf-var'),
      // Sonst legt LuaTeX Schriftdaten im TeX-Ordner ab. Auf dem Mac liegt der in Typenook.app und darf sich nicht ändern.
      ...(!WINDOWS && { TEXMFCACHE: path.join(this.cache, 'texmf-var') }),
      // pdfTeX findet sein Format unter Windows in Ordnern mit Umlauten womöglich nicht. Der relative Weg enthält
      // nur Typenooks eigene Ordnernamen. Das leere Ende steht für die üblichen Orte.
      ...(texDir && { TEXFORMATS: [...ENGINES.map(engine => path.relative(texDir, path.join(this.cache, 'texmf-var', 'web2c', engine)).split(path.sep).join('/')), ''].join(path.delimiter) }),
      // Biber entpackt sich beim ersten Start. Dauerhaft abgelegt, kostet das nur einmal Zeit.
      PAR_GLOBAL_TMPDIR: path.join(this.cache, 'par'),
      // TeX darf nur im Arbeitsordner schreiben und keine Programme starten.
      openout_any: 'p',
      shell_escape: 'f',
      // cmd.exe sucht Programme sonst zuerst im Arbeitsordner, also im fremden Projekt.
      NoDefaultCurrentDirectoryInExePath: '1',
    }
  }

  async which(name) {
    for (const dir of [this.extraBin, this.bin]) {
      const file = path.join(dir, exe(name))
      if (await exists(file)) return file
    }
    return null
  }

  /** `texDir` ist der Ordner, in dem TeX selbst läuft. */
  async run(name, args, options) {
    const file = await this.which(name)
    if (!file) throw new Error(`${name} fehlt in dieser TeX-Installation`)
    return run(file, args, { ...options, env: this.env(options.texDir) })
  }

  /** Einmalige Einrichtung: Biber entpacken, Format und Schriftdatenbank bauen. */
  prepare(log = () => {}) {
    this.ready ??= this.#prepare(log).catch(error => {
      this.ready = undefined
      throw error
    })
    return this.ready
  }

  async #prepare(log) {
    const marker = path.join(this.cache, 'bereit.json')
    const engines = (await Promise.all(ENGINES.map(name => this.which(name)))).filter(Boolean)
    // Nach einem TeX-Update passen die Formate nicht mehr zu den Programmen.
    const stamp = (await Promise.all(engines.map(async file => `${path.basename(file)} ${(await fs.stat(file)).mtimeMs}`))).join(', ')
    if ((await readJson(marker, {})).stamp === stamp) return
    log('TeX wird einmalig vorbereitet. Das kann unter Windows bis zu zwei Minuten dauern.')
    await fs.rm(this.cache, { recursive: true, force: true })
    for (const dir of ['bin', 'tmp', 'par', 'texmf-var']) await fs.mkdir(path.join(this.cache, dir), { recursive: true })
    const cwd = path.join(this.cache, 'tmp')
    await this.#prepareBiber(cwd, log)
    await this.#buildFormat('pdftex', 'pdflatex', cwd, ['-etex', '-translate-file=cp227.tcx', '*pdflatex.ini'])
    if (await this.#buildFormat('luahbtex', 'lualatex', cwd, ['lualatex.ini'])) {
      // Die Suche nach einem Schriftnamen lässt luaotfload seine Datenbank anlegen.
      await fs.writeFile(path.join(cwd, 'schriften.tex'), '\\documentclass{article}\\usepackage{fontspec}\\setmainfont{Times New Roman}\\begin{document}Test\\end{document}')
      await this.run('lualatex', ['-interaction=nonstopmode', 'schriften.tex'], { cwd, timeout: 600_000 })
    }
    await fs.writeFile(marker, JSON.stringify({ stamp, bin: this.bin }))
    log('TeX ist bereit.')
  }

  /** Baut ein Format, falls die TeX-Installation keines mitbringt. Liefert false, wenn das Programm fehlt. */
  async #buildFormat(engine, name, cwd, source) {
    if (!(await this.which(engine))) return false
    const found = await this.run('kpsewhich', [`-engine=${engine}`, `${name}.fmt`], { cwd }).catch(() => ({ out: '' }))
    if (found.out.trim()) return true
    const dir = path.join(this.cache, 'texmf-var', 'web2c', engine)
    await fs.mkdir(dir, { recursive: true })
    const made = await this.run(engine, ['-ini', `-jobname=${name}`, `-progname=${name}`, '-interaction=nonstopmode', ...source], { cwd: dir })
    if (made.code !== 0) throw new Error(`Das Format ${name} ließ sich nicht bauen: ${made.out.slice(-500)}`)
    return true
  }

  async #prepareBiber(cwd, log) {
    const biber = await this.which('biber')
    if (!biber) return
    const works = async () => (await this.run('biber', ['--version'], { cwd, timeout: 300_000 })).code === 0
    if (await works()) return
    if (process.platform === 'darwin') {
      // Biber aus TeX Live 2026 ruft lipo mit einer Option auf, die Xcode 27 nicht mehr kennt. Die reine Fassung braucht das nicht.
      const thin = path.join(this.extraBin, 'biber')
      const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
      const made = await run('/usr/bin/lipo', [await fs.realpath(biber), '-thin', arch, '-output', thin], { cwd, env: process.env }).catch(() => ({ code: 1 }))
      if (made.code === 0 && (await works())) return
      await fs.rm(thin, { force: true })
    }
    log('Achtung: Biber startet nicht. Literaturverzeichnisse mit biblatex werden fehlen.')
  }
}
