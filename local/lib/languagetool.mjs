import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { WINDOWS } from './config.mjs'
import { exists, UserError } from './files.mjs'

const SETTINGS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'languagetool')
const IDLE = 15 * 60_000
const START_TIME = 60_000
const CHECK_TIME = 30_000
// Ab hier wie services/web/modules/ultra-languagetool/app/src/LanguageToolRouter.mjs, nur mit Deutsch und Englisch.
const MAX_TEXT_LENGTH = 20_000
const MAX_SEGMENTS = 5000
const MAX_REPLACEMENTS = 5
const LANGUAGES = { de: 'de-DE', de_AT: 'de-AT', de_CH: 'de-CH', en: 'en-US', en_AU: 'en-AU', en_CA: 'en-CA', en_GB: 'en-GB', en_US: 'en-US', en_ZA: 'en-ZA' }
const DISABLED_RULES = 'WHITESPACE_RULE,UNPAIRED_BRACKETS,EN_QUOTES,TYPOGRAFISCHE_ANFUEHRUNGSZEICHEN'

/**
 * Grammatikprüfung aus dem Zusatzpaket. Startet mit der ersten Prüfung und endet einige Zeit nach der letzten.
 * Texte und Meldungen von LanguageTool werden nie protokolliert.
 */
export class LanguageTool {
  #running // Versprechen auf { child, url }
  #active = 0

  constructor(config, { idle = IDLE } = {}) {
    this.app = path.join(config.languagetool, 'programm')
    this.ownJava = path.join(config.languagetool, 'java', 'bin', WINDOWS ? 'java.exe' : 'java')
    this.idle = idle
  }

  /** Pfad zu Java, oder null, wenn das Zusatzpaket fehlt. */
  async java() {
    if (!(await exists(path.join(this.app, 'Waechter.class')))) return null
    if (await exists(this.ownJava)) return this.ownJava
    if (process.platform !== 'darwin') return null
    const home = await new Promise(resolve => execFile('/usr/libexec/java_home', ['-v', '21+'], (error, out) => resolve(error ? '' : out.trim())))
    // Fehlt eine passende Fassung, nennt macOS irgendeine andere.
    const release = home && (await fs.readFile(path.join(home, 'release'), 'utf8').catch(() => ''))
    return /^JAVA_VERSION="(\d+)/m.exec(release)?.[1] >= 21 ? path.join(home, 'bin', 'java') : null
  }

  async check({ language, annotation } = {}) {
    if (!Object.hasOwn(LANGUAGES, language) || !valid(annotation)) throw new UserError('Nicht verfügbar')
    const java = this.#running || (await this.java())
    // Bei 400 fragt die Oberfläche bis zum nächsten Laden nicht weiter nach, sonst versucht sie es nach einer Minute erneut.
    if (!java) throw new UserError('Nicht verfügbar')
    clearTimeout(this.timer)
    this.#active++
    try {
      const { url } = await (this.#running ??= this.#start(java))
      const response = await fetch(`${url}/v2/check`, {
        method: 'POST',
        body: new URLSearchParams({ language: LANGUAGES[language], disabledRules: DISABLED_RULES, data: JSON.stringify({ annotation }) }),
        signal: AbortSignal.timeout(CHECK_TIME),
      })
      if (!response.ok) throw new Error(`Status ${response.status}`)
      const { matches } = await response.json()
      return {
        matches: matches.map(({ offset, length, message, replacements, rule }) => ({
          offset,
          length,
          message,
          replacements: replacements.slice(0, MAX_REPLACEMENTS).map(r => r.value),
          ruleId: rule.id,
          issueType: rule.issueType,
        })),
      }
    } catch (error) {
      // Nur die Art des Fehlers, sein Text könnte die Anfrage enthalten.
      console.error(`LanguageTool: ${error instanceof StartError ? error.message : error.name}`)
      throw new UserError('Die Grammatikprüfung antwortet gerade nicht.', 503)
    } finally {
      if (!--this.#active) this.timer = setTimeout(() => this.stop(), this.idle).unref()
    }
  }

  async #start(java) {
    try {
      const port = await freePort()
      // Relative Pfade: Unter Windows liest Java Umlaute in Argumenten nicht sicher.
      const setting = name => path.relative(this.app, path.join(SETTINGS, name))
      const args = [
        '-Xmx768m', '-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1', '-Djava.net.preferIPv4Stack=true', `-Dlogback.configurationFile=${setting('logback.xml')}`,
        '-cp', ['.', 'languagetool-server.jar'].join(path.delimiter), 'Waechter', '--config', setting('server.properties'), '--port', String(port),
      ]
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(_JAVA_OPTIONS|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH)$/i.test(key)))
      // Endet Typenook, schließt die Leitung zur Standardeingabe, und Waechter.java beendet LanguageTool.
      const child = spawn(java, args, { cwd: this.app, env, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      this.child = child
      let failure
      child.stdin.on('error', () => {})
      child.on('error', error => (failure = `ließ sich nicht starten (${error.code})`))
      child.on('exit', code => {
        failure = `beendet, Exit-Code ${code}`
        if (this.child === child) this.#running = this.child = undefined
      })
      const url = `http://127.0.0.1:${port}`
      for (const end = Date.now() + START_TIME; ; await sleep(50)) {
        if (failure) throw new StartError(failure)
        if (await fetch(`${url}/v2/healthcheck`).then(r => r.ok, () => false)) return { url }
        if (Date.now() > end) {
          child.kill('SIGKILL')
          throw new StartError('startet nicht')
        }
      }
    } catch (error) {
      this.#running = undefined
      throw error
    }
  }

  /** Beendet LanguageTool, falls es läuft. Die nächste Prüfung startet es neu. */
  async stop() {
    clearTimeout(this.timer)
    const { child } = this
    this.#running = this.child = undefined
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return
    const gone = once(child, 'exit')
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    await gone
    clearTimeout(timer)
  }
}

class StartError extends Error {}

function valid(annotation) {
  if (!Array.isArray(annotation) || !annotation.length || annotation.length > MAX_SEGMENTS) return false
  let length = 0
  for (const segment of annotation) {
    const { text, markup, interpretAs } = segment ?? {}
    if (typeof text === 'string') length += text.length
    else if (typeof markup === 'string' && (interpretAs === undefined || typeof interpretAs === 'string')) length += markup.length
    else return false
  }
  return length <= MAX_TEXT_LENGTH
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}
