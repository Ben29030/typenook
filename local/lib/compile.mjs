import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import SynctexOutputParser from '../../services/clsi/app/js/SynctexOutputParser.js'
import { readJson, retryBusy, UserError, writeAtomic } from './files.mjs'

// Eigene Regeln für latexmk, das von sich aus nur den Index mit makeindex baut. Die Namen legen die Pakete fest.
const RULES = 'ultraleaf.latexmkrc'
const LATEXMKRC = `
sub ul_makeindex {
  my ($base, $style, $log, $to, $from) = @_;
  my ($name, $path) = fileparse($base);
  pushd($path);
  my $ist = $style || "$name.ist";
  # Mit der Option xindy schreibt glossaries eine .xdy-Datei, die makeindex nicht lesen kann.
  my $ret = $style || -e $ist ? system('makeindex', '-q', '-s', $ist, '-t', "$name.$log", '-o', "$name.$to", "$name.$from") : 0;
  popd();
  return $ret;
}
sub ul_glo { return ul_makeindex($_[0], '', 'glg', 'gls', 'glo'); }
sub ul_acn { return ul_makeindex($_[0], '', 'alg', 'acr', 'acn'); }
sub ul_slo { return ul_makeindex($_[0], '', 'slg', 'sls', 'slo'); }
sub ul_nlo { return ul_makeindex($_[0], 'nomencl.ist', 'nlg', 'nls', 'nlo'); }
add_cus_dep('glo', 'gls', 0, 'ul_glo');
add_cus_dep('acn', 'acr', 0, 'ul_acn');
add_cus_dep('slo', 'sls', 0, 'ul_slo');
add_cus_dep('nlo', 'nls', 0, 'ul_nlo');
1;
`
const FLAGS = { lualatex: '-lualatex', pdflatex: '-pdf', xelatex: '-xelatex', latex: '-pdfdvi' }
const ENGINES = { lualatex: 'lualatex', pdflatex: 'pdflatex', xelatex: 'xelatex', latex: 'latex' }
const TIMEOUT = 5 * 60_000
const KEEP_BUILDS = 3
const DRAFT = '\\PassOptionsToPackage{draft}{graphicx}\\PassOptionsToPackage{draft}{graphics}'
const PROGRAM = /\.(exe|com|bat|cmd|ps1|vbs|js|dll)$/i

export class Compiler {
  #active = new Map() // Projekt → AbortController

  constructor(config, tex) {
    this.root = path.join(config.system, 'compiles')
    this.output = path.join(config.system, 'ausgabe')
    this.tex = tex
  }

  dirOf(project) {
    return path.join(this.root, project.id)
  }

  stop(project) {
    this.#active.get(project.id)?.abort()
  }

  async compile(project, { rootDocId, rootResourcePath, draft, stopOnFirstError, signal } = {}) {
    if (this.#active.has(project.id)) return { status: 'compile-in-progress', outputFiles: [] }
    const abort = new AbortController()
    const stop = () => abort.abort()
    signal?.addEventListener('abort', stop)
    this.#active.set(project.id, abort)
    const started = performance.now()
    try {
      if (!this.tex) throw new UserError('TeX wurde nicht gefunden.', 500)
      const { main, compiler: wanted, sources } = await project.run(() => this.#sync(project, { rootDocId, rootResourcePath, draft }))
      if (!main) return { status: 'validation-problems', validationProblems: { mainFile: { path: 'main.tex' } }, outputFiles: [] }
      await this.#prepared(project)
      // Das kleine Paket enthält nur LuaLaTeX, damit lassen sich die meisten anderen Dokumente auch übersetzen.
      const compiler = (await this.tex.which(ENGINES[wanted])) ? wanted : 'lualatex'
      const cwd = this.dirOf(project)
      const up = '../'.repeat(main.split('/').length - 1)
      const args = [
        '-norc', // latexmkrc ist Perl und könnte beliebige Befehle ausführen
        '-r',
        RULES, // ohne Pfad, Perl kommt unter Windows nicht mit Umlauten in Pfaden zurecht
        '-gt',
        ...(up ? ['-cd', `-auxdir=${up}`, `-outdir=${up}`] : []),
        '-jobname=output',
        '-synctex=1',
        '-interaction=batchmode',
        '-latexoption=-no-shell-escape',
        '-time',
        stopOnFirstError ? '-halt-on-error' : '-f',
        FLAGS[compiler],
        main,
      ]
      // Ein altes PDF darf nach einem Fehler nicht wie ein neues aussehen.
      await retryBusy(() => fs.rm(path.join(cwd, 'output.pdf'), { force: true }))
      const begin = Date.now()
      const texDir = path.join(cwd, path.dirname(main))
      const result = await this.tex.run('latexmk', args, { cwd, texDir, timeout: TIMEOUT, signal: abort.signal })
      if (result.stopped) return { status: 'terminated', outputFiles: [] }
      await this.#ensureLog(path.join(cwd, 'output.log'), begin, result.out)
      const outputFiles = await this.#collect(project, sources, texDir)
      const hasPdf = outputFiles.some(f => f.path === 'output.pdf' && f.size > 0)
      const status = result.timedOut ? 'timedout' : hasPdf ? 'success' : stopOnFirstError ? 'stopped-on-first-error' : 'failure'
      const runs = result.out.match(/^Run number \d+ of .*latex/gm)?.length ?? 0
      return {
        status,
        outputFiles,
        hauptdatei: main,
        compileGroup: 'standard',
        stats: { 'latex-runs': runs },
        timings: { compileE2E: Math.round(performance.now() - started) },
      }
    } finally {
      signal?.removeEventListener('abort', stop)
      this.#active.delete(project.id)
    }
  }

  /** Wartet auf die einmalige Einrichtung von TeX. Dauert sie noch an, erklärt der Editor die Wartezeit. */
  async #prepared(project) {
    let told = false
    const timer = setTimeout(() => {
      told = true
      project.emit('einrichtung', true)
    }, 1000)
    try {
      await this.tex.prepare()
    } finally {
      clearTimeout(timer)
      if (told) project.emit('einrichtung', false)
    }
  }

  /** Gleicht die Arbeitskopie mit dem Projekt ab. Hilfsdateien früherer Läufe bleiben für schnelle Folgeläufe. */
  async #sync(project, { rootDocId, rootResourcePath, draft }) {
    await project.refreshDocs()
    const { files } = await project.scan()
    const root =
      files.find(f => f.isDoc && f._id === rootDocId) ??
      files.find(f => f.isDoc && f.path === rootResourcePath) ??
      (await project.rootDoc(files))
    const compiler = await project.compiler(files)
    const dir = this.dirOf(project)
    await fs.mkdir(dir, { recursive: true })
    const listFile = path.join(this.root, `${project.id}.json`)
    const before = await readJson(listFile, {})
    const after = {}
    for (const file of files) {
      if (file.path === 'output.pdf' || PROGRAM.test(file.path)) continue
      const key = `${file.stat.mtimeMs}:${file.stat.size}`
      const target = path.join(dir, file.path)
      if (before[file.path] !== key) {
        await fs.mkdir(path.dirname(target), { recursive: true })
        await retryBusy(() => fs.copyFile(path.join(project.dir, file.path), target, constants.COPYFILE_FICLONE))
      }
      after[file.path] = key
    }
    for (const old of Object.keys(before)) if (!(old in after)) await fs.rm(path.join(dir, old), { force: true })
    if (root && draft) {
      const target = path.join(dir, root.path)
      const text = await fs.readFile(path.join(project.dir, root.path), 'utf8')
      await retryBusy(() => fs.writeFile(target, DRAFT + text))
      after[root.path] = 'entwurf'
    }
    // Zuletzt, damit eine gleichnamige Datei aus dem Projekt nie als Perl läuft.
    await retryBusy(() => fs.writeFile(path.join(dir, RULES), LATEXMKRC))
    after[RULES] = 'regeln'
    await writeAtomic(listFile, JSON.stringify(after))
    return { main: root?.path, compiler, sources: after }
  }

  /** Startet TeX gar nicht erst, gibt es kein Protokoll. Dann zeigt die Oberfläche die Meldungen von latexmk. */
  async #ensureLog(file, begin, out) {
    const stat = await fs.stat(file).catch(() => null)
    // Manche Dateisysteme runden die Zeit auf zwei Sekunden.
    if (stat && stat.mtimeMs > begin - 2000) return
    await fs.writeFile(file, `! TeX hat nicht gestartet oder kein Protokoll geschrieben.\n\n${out}`)
  }

  /** Legt die Ausgabe je Lauf ab, damit das angezeigte PDF beim nächsten Compile stehen bleibt. */
  async #collect(project, sources, texDir) {
    const from = this.dirOf(project)
    const base = path.join(this.output, project.id)
    const build = `${Date.now().toString(16)}-${randomBytes(8).toString('hex')}`
    const result = []
    for (const entry of await fs.readdir(from, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const rel = path.relative(from, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')
      if (rel in sources) continue
      const target = path.join(base, build, rel)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.copyFile(path.join(from, rel), target, constants.COPYFILE_FICLONE)
      const { size } = await fs.stat(target)
      result.push({
        path: rel,
        url: `/project/${project.id}/build/${build}/output/${rel.split('/').map(encodeURIComponent).join('/')}`,
        type: path.extname(rel).slice(1),
        build,
        size,
        ...(rel === 'output.pdf' && { ranges: [], contentId: undefined }),
      })
    }
    await this.#prepareJumps(from, path.join(base, build), texDir)
    const builds = (await fs.readdir(base)).sort()
    for (const old of builds.slice(0, -KEEP_BUILDS)) await fs.rm(path.join(base, old), { recursive: true, force: true })
    return result
  }

  outputFile(project, build, rel) {
    if (!/^[0-9a-f]+-[0-9a-f]+$/.test(build)) throw new UserError('Nicht gefunden', 404)
    const base = path.join(this.output, project.id, build)
    const file = path.resolve(base, rel)
    if (!file.startsWith(base + path.sep)) throw new UserError('Nicht gefunden', 404)
    return file
  }

  async clear(project) {
    this.stop(project)
    for (const target of [this.dirOf(project), path.join(this.root, `${project.id}.json`), path.join(this.output, project.id)]) {
      await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }

  /**
   * synctex.exe kommt unter Windows nicht mit Umlauten in Pfaden zurecht. Deshalb bekommt es eine Kopie, in der
   * die Quelldateien nur Nummern heißen. Die Zuordnung liegt daneben.
   */
  async #prepareJumps(from, build, texDir) {
    const packed = await fs.readFile(path.join(build, 'output.synctex.gz')).catch(() => null)
    if (!packed) return
    const root = await fs.realpath(from)
    const base = await fs.realpath(texDir)
    const names = {}
    // latin1 bildet jedes Byte auf ein Zeichen ab, so bleibt der Rest der Datei unverändert.
    const text = (await promisify(gunzip)(packed)).toString('latin1').replace(/^Input:(\d+):(.*?)\r?$/gm, (_, tag, raw) => {
      const utf8 = Buffer.from(raw, 'latin1').toString('utf8')
      const name = utf8.includes('\ufffd') ? raw : utf8
      names[tag] = path.relative(root, path.resolve(base, name)).split(path.sep).join('/').normalize('NFC')
      return `Input:${tag}:quelle${tag}.tex`
    })
    const dir = path.join(build, 'sprung')
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, 'output.synctex.gz'), await promisify(gzip)(Buffer.from(text, 'latin1'), { level: 1 }))
    await fs.writeFile(path.join(dir, 'quellen.json'), JSON.stringify(names))
  }

  /** Läuft im Ordner der Kopie und bekommt nur Namen ohne Sonderzeichen. */
  async #synctex(project, build) {
    const dir = this.outputFile(project, build, 'sprung')
    const names = await readJson(path.join(dir, 'quellen.json'))
    if (!names) return { names: {}, run: async () => '' }
    return { names, run: async (...args) => (await this.tex.run('synctex', args, { cwd: dir, timeout: 60_000 })).out }
  }

  async fromCode(project, { file, line, column, buildId }) {
    const { names, run } = await this.#synctex(project, buildId)
    for (const [tag, name] of Object.entries(names)) {
      if (name !== file.normalize('NFC')) continue
      const found = SynctexOutputParser.parseViewOutput(await run('view', '-i', `${line}:${column}:quelle${tag}.tex`, '-o', 'output.pdf'))
      if (found.length) return found
    }
    return []
  }

  async fromPdf(project, { page, h, v, buildId }) {
    const { names, run } = await this.#synctex(project, buildId)
    const found = SynctexOutputParser.parseEditOutput(await run('edit', '-o', `${page}:${h}:${v}:output.pdf`), '')
    return found.flatMap(entry => {
      const name = names[entry.file?.match(/quelle(\d+)\.tex$/)?.[1]]
      return name ? [{ ...entry, file: name }] : []
    })
  }

  async wordCount(project, file) {
    if (!this.tex) throw new UserError('TeX wurde nicht gefunden.')
    const { out } = await this.tex.run('texcount', ['-nocol', '-inc', path.basename(file)], { cwd: path.join(project.dir, path.dirname(file)), timeout: 60_000 })
    // Je eingebundener Datei steht ein Block da, die Gesamtsumme kommt zuletzt.
    const number = label => Number([...out.matchAll(new RegExp(`${label}[^:\\n]*: *(\\d+)`, 'g'))].at(-1)?.[1] ?? 0)
    return {
      encode: out.match(/Encoding: *(\S+)/)?.[1] ?? '',
      textWords: number('Words in text'),
      headWords: number('Words in headers'),
      outside: number('Words outside text'),
      headers: number('Number of headers'),
      elements: number('Number of floats/tables/figures'),
      mathInline: number('Number of math inlines'),
      mathDisplay: number('Number of math displayed'),
      errors: Number(out.match(/\(errors:(\d+)\)/)?.[1] ?? 0),
      messages: '',
    }
  }
}
