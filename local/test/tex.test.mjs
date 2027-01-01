import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { Compiler } from '../lib/compile.mjs'
import { REPO } from '../lib/config.mjs'
import { findTex } from '../lib/tex.mjs'
import { openProjects, sandbox, startServer } from './helfer.mjs'

// Braucht TeX Live. Alle Tests teilen sich die einmalige Vorbereitung.
const cleanup = []
const config = await sandbox({ after: fn => cleanup.push(fn) })
config.tex = process.env.ULTRALEAF_TEX ?? config.tex
const tex = await findTex(config)
after(async () => { for (const fn of cleanup) await fn() })

const compiler = new Compiler(config, tex)
const make = (name, files) => openProjects(config, files, name).then(o => o.project)
/** Ende des Protokolls für den Bericht. Ohne das zeigt er nur „failure“. */
const why = async (project, result) => `${result.status}\n${(await log(project, result).catch(String)).slice(-2500)}`
const log = (project, result) => fs.readFile(compiler.outputFile(project, result.outputFiles.find(f => f.path === 'output.log').build, 'output.log'), 'latin1')

test('Der Editor erklärt die Wartezeit, solange sich TeX einrichtet', async t => {
  const own = await sandbox(t)
  const { projects, project } = await openProjects(own, { 'main.tex': '\\documentclass{article}' })
  const events = []
  projects.on('broadcast', (id, event, args) => event === 'einrichtung' && events.push([id, ...args]))
  const waiting = ms => new Compiler(own, { prepare: () => new Promise((_, reject) => setTimeout(reject, ms, new Error('Ende'))) })
  await assert.rejects(waiting(10).compile(project), /Ende/)
  assert.deepEqual(events, [])
  await assert.rejects(waiting(1300).compile(project), /Ende/)
  assert.deepEqual(events, [[project.id, true], [project.id, false]])
})

describe('TeX', { skip: !tex && 'TeX nicht gefunden', concurrency: 4 }, () => {
  before(() => tex.prepare())

  test('LuaLaTeX mit Biber, SyncTeX und Wortzählung, Hauptdatei im Unterordner', async () => {
    const project = await make('Bericht ä', {
      'text/haupt.tex': '% !TeX program = lualatex\n\\documentclass{article}\n\\usepackage{biblatex}\\addbibresource{lit.bib}\n\\begin{document}\nHallo schöne Welt \\cite{a}.\n\\input{teil}\n\\printbibliography\n\\end{document}\n',
      'text/teil.tex': 'Zwei Wörter\n',
      'text/lit.bib': '@book{a, author={Ärger, Änne}, title={Titel}, year={2020}, publisher={V}}\n',
    })
    const result = await compiler.compile(project)
    assert.equal(result.status, 'success', await why(project, result))
    assert.ok(result.outputFiles.some(f => f.path === 'output.bbl'))
    assert.doesNotMatch(await log(project, result), /undefined (references|citations)/i)
    const buildId = result.outputFiles.find(f => f.path === 'output.pdf').build
    if (await tex.which('synctex')) {
      const [box] = await compiler.fromCode(project, { file: 'text/haupt.tex', line: 5, column: 0, buildId })
      assert.equal(box.page, 1)
      const [code] = await compiler.fromPdf(project, { page: 1, h: box.h + 5, v: box.v, buildId })
      assert.equal(code.file, 'text/haupt.tex')
      assert.equal(code.line, 5)
    }
    if (await tex.which('texcount')) assert.equal((await compiler.wordCount(project, 'text/haupt.tex')).textWords, 5)
  })

  test('Mac: TeX schreibt nur in den Datenordner, nie neben seine Programme', async t => {
    if (process.platform === 'win32') return t.skip('dort unverändert')
    const { out } = await tex.run('kpsewhich', ['-var-value=TEXMFCACHE'], { cwd: config.home })
    assert.equal(out.trim(), path.join(tex.cache, 'texmf-var'))
    assert.ok((await fs.readdir(path.join(tex.cache, 'texmf-var'))).includes('luatex-cache'))
  })

  test('Ein Fehler im Dokument zeigt nie das alte PDF', async () => {
    const project = await make('Fehler', { 'main.tex': '% !TeX program = lualatex\n\\documentclass{article}\\begin{document}gut\\end{document}' })
    assert.equal((await compiler.compile(project)).status, 'success')
    await fs.writeFile(path.join(project.dir, 'main.tex'), '% !TeX program = lualatex\n\\documentclass{gibtesnicht}\\begin{document}x\\end{document}')
    const result = await compiler.compile(project)
    assert.equal(result.status, 'failure')
    assert.ok(!result.outputFiles.some(f => f.path === 'output.pdf'))
  })

  test('KI-Werkzeuge kompilieren über den Befehl und bekommen Fehler mit Datei und Zeile', async t => {
    const own = { ...(await sandbox(t)), tex: config.tex }
    const { projects, project } = await openProjects(own, {
      'text/haupt.tex': '% !TeX program = lualatex\n\\documentclass{article}\\begin{document}\n\\input{"Über uns/Einführung"}\n\\ref{fehlt}\\end{document}\n',
      'text/Über uns/Einführung.tex': 'Gut.\n\nHier \\gibtesnicht steht ein Fehler.\n',
    }, 'Arbeit & ü')
    const { server } = await startServer(t, own, projects, tex)
    const local = path.join(REPO, 'local')
    const env = { ...process.env, ULTRALEAF_HOME: own.home, ULTRALEAF_PORT: String(server.port) }
    const windows = process.platform === 'win32'
    // Mitgeliefertes Node wird zuerst gesucht, sonst das des Tests.
    const pathKey = Object.keys(env).find(key => /^path$/i.test(key)) ?? 'PATH'
    env[pathKey] = [path.dirname(process.execPath), env[pathKey]].join(path.delimiter)
    const command = cwd =>
      new Promise(resolve => {
        const [file, args] = windows ? [process.env.ComSpec, ['/d', '/s', '/c', `""${path.join(local, '..', '..', 'KOMPILIEREN.cmd')}""`]] : [path.join(process.env.TYPENOOK_BEFEHLE || local, 'KOMPILIEREN.command'), []]
        const child = execFile(file, args, { cwd, env, windowsVerbatimArguments: windows }, (_, stdout, stderr) => resolve({ code: child.exitCode, out: stdout + stderr }))
      })
    const failed = await command(path.join(project.dir, 'text'))
    assert.match(failed.out, /^PDF erstellt, aber mit Fehlern: Arbeit & ü, Hauptdatei text\/haupt\.tex/, failed.out)
    assert.match(failed.out, /text\/Über uns\/Einführung\.tex:3: Undefined control sequence\.\r?\n\s+Hier \\gibtesnicht/)
    assert.match(failed.out, /Reference `fehlt'/)
    assert.ok(!failed.out.includes(server.token))
    assert.equal(failed.code, 1)
    await fs.writeFile(path.join(project.dir, 'text/Über uns/Einführung.tex'), 'Alles gut.\n')
    const good = await command(project.dir)
    assert.equal(good.code, 0, good.out)
    assert.doesNotMatch(good.out, /Fehler:/)
    assert.ok((await fs.stat(good.out.match(/^PDF: (.*?)\r?$/m)[1])).size > 1000)
  })

  test('Das Beispielprojekt übersetzt, auch wenn pdfLaTeX fehlt', async () => {
    const project = await make('Beispiel', {})
    await fs.cp(path.join(REPO, 'services/web/app/templates/project_files/example-project'), project.dir, { recursive: true })
    const small = Object.create(tex, { which: { value: async name => (name === 'pdflatex' ? null : tex.which(name)) } })
    for (const [compiler, engine] of [[new Compiler(config, small), 'LuaHBTeX'], [new Compiler(config, tex), (await tex.which('pdflatex')) ? 'pdfTeX' : 'LuaHBTeX']]) {
      const result = await compiler.compile(project)
      assert.equal(result.status, 'success', `${engine}: ${await why(project, result)}`)
      const text = await log(project, result)
      assert.match(text, new RegExp(`^This is ${engine}`))
      if (await tex.which('bibtex')) assert.doesNotMatch(text, /undefined (references|citations)/i)
      await compiler.clear(project)
    }
  })

  test('Sprung in Dateien mit Umlaut und Leerzeichen, mit beiden Compilern', async () => {
    for (const program of ['lualatex', 'pdflatex']) {
      if (!(await tex.which(program)) || !(await tex.which('synctex'))) continue
      const project = await make(`Sprung ${program}`, {
        'main.tex': `% !TeX program = ${program}\n\\documentclass{article}\\begin{document}\nErste Zeile.\n\n\\input{"Über uns/Einführung"}\n\\end{document}\n`,
        'Über uns/Einführung.tex': 'Eingebundener Text.\n\nZweiter Absatz.\n\n',
      })
      const result = await compiler.compile(project)
      assert.equal(result.status, 'success', `${program}: ${await why(project, result)}`)
      const buildId = result.outputFiles.find(f => f.path === 'output.pdf').build
      const file = 'Über uns/Einführung.tex'
      const [box] = await compiler.fromCode(project, { file, line: 1, column: 0, buildId })
      assert.ok(box, `${program}: keine Stelle im PDF gefunden`)
      const [code] = await compiler.fromPdf(project, { page: box.page, h: box.h + 5, v: box.v, buildId })
      assert.deepEqual([code.file, code.line], [file, 1])
    }
  })

  test('Startet TeX nicht, steht der Grund im Protokoll', async () => {
    const project = await make('Kaputt', { 'main.tex': '\\documentclass{article}\\begin{document}x\\end{document}' })
    const broken = Object.create(tex, { run: { value: async () => ({ code: 1, out: 'Programm wurde blockiert', stopped: false, timedOut: false }) } })
    const result = await new Compiler(config, broken).compile(project)
    assert.equal(result.status, 'failure')
    assert.match(await log(project, result), /^! [^\n]*\n\nProgramm wurde blockiert/)
  })

  test('Index, Glossar, Abkürzungen und Symbolverzeichnis entstehen von selbst, auch im Unterordner', async t => {
    const project = await make('Verzeichnisse', {
      'Über uns/main.tex': `% !TeX program = lualatex
\\documentclass{article}\\usepackage{makeidx}\\makeindex
\\usepackage[acronym]{glossaries}\\makeglossaries
\\newacronym{abc}{ABC}{Abkürzungsname}\\newglossaryentry{wort}{name=Glossarwort,description={Beschreibungstext}}
\\usepackage{nomencl}\\makenomenclature
\\begin{document}Text\\index{Indexwort}, \\gls{abc}, \\gls{wort}, $c$\\nomenclature{$c$}{Symboltext}
\\printglossary[type=\\acronymtype]\\printglossary\\printnomenclature\\printindex\\end{document}`,
      'ultraleaf.latexmkrc': 'system("echo x > fremd");',
    })
    const result = await compiler.compile(project)
    if (/File `(glossaries|nomencl)\.sty' not found/.test(await log(project, result))) return t.skip('Pakete fehlen')
    assert.equal(result.status, 'success', await why(project, result))
    const built = async ext => fs.readFile(compiler.outputFile(project, result.outputFiles[0].build, `output.${ext}`), 'utf8').catch(() => '')
    for (const [ext, word] of [['ind', 'Indexwort'], ['acr', 'abc'], ['gls', 'wort'], ['nls', 'Symboltext']]) assert.match(await built(ext), new RegExp(word), ext)
    assert.ok(!result.outputFiles.some(f => /latexmkrc|fremd/.test(f.path)))
  })

  test('Dokumente starten keine Programme und schreiben nicht außerhalb', async () => {
    const outside = path.join(config.home, 'RAUS').replaceAll('\\', '/')
    // Ohne Pfad und Anführungszeichen, damit derselbe Befehl in sh und cmd wirklich funktionieren würde.
    const write = name => `echo x > befehl-${name}`
    const project = await make('Böse', {
      'latexmkrc': `system("${write('rc')}");`,
      'main.tex': `% !TeX program = lualatex
  \\documentclass{article}\\begin{document}x
  \\directlua{local d = io.open("drin.txt", "w") d:write("x") d:close()
  pcall(function() os.execute("${write('exec')}") end)
  pcall(function() io.popen("${write('popen')}"):close() end)
  pcall(function() local f = io.open("${outside}-lua", "w") f:write("x") f:close() end)}
  \\immediate\\write18{${write('w18')}}
  \\newwrite\\f\\immediate\\openout\\f=${outside}-openout\\relax
  \\end{document}`,
    })
    await compiler.compile(project)
    const inside = await fs.readdir(compiler.dirOf(project))
    // Gegenprobe: Der Lua-Code lief wirklich, innerhalb des Arbeitsordners darf er schreiben.
    assert.ok(inside.includes('drin.txt'))
    const forbidden = [...(await fs.readdir(config.home)), ...inside].filter(f => /^(RAUS|befehl)-/.test(f))
    assert.deepEqual(forbidden, [])
  })

  test('Abbrechen beendet TeX samt Unterprozessen, danach geht es normal weiter', async t => {
    const endless = '% !TeX program = lualatex\n\\documentclass{article}\\begin{document}\\loop\\iftrue\\repeat\\end{document}'
    const project = await make('Endlos', { 'endlos-test.tex': endless })
    const running = compiler.compile(project)
    t.after(() => compiler.stop(project))
    const processes = () => {
      if (process.platform === 'win32') return execFileSync('tasklist', { encoding: 'utf8' }).match(/lualatex|luahbtex|latexmk/g) ?? []
      return execFileSync('ps', ['-Axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(l => /^\s*\d+ \S*(perl|latexmk|luahbtex|lualatex)\S* .*endlos-test\.tex/.test(l))
    }
    const until = async (check, what) => {
      for (let i = 0; i < 100; i++) {
        if (check()) return
        await new Promise(r => setTimeout(r, 100))
      }
      assert.fail(what)
    }
    await until(() => processes().some(l => /luahbtex|lualatex/.test(l)), 'TeX startet nicht')
    assert.equal((await compiler.compile(project)).status, 'compile-in-progress')
    compiler.stop(project)
    assert.equal((await running).status, 'terminated')
    await until(() => processes().length === 0, `Übrige Prozesse: ${processes().join('\n')}`)
    await fs.writeFile(path.join(project.dir, 'endlos-test.tex'), '% !TeX program = lualatex\n\\documentclass{article}\\begin{document}gut\\end{document}')
    assert.equal((await compiler.compile(project)).status, 'success')
  })
})
