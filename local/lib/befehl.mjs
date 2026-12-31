import http from 'node:http'
import path from 'node:path'
import { loadConfig } from './config.mjs'
import { readJson } from './files.mjs'

const STOPPED = 'Typenook läuft nicht. Bitte zuerst starten.'

function request(config, token, what, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: config.port, path: `/lokal/${what}`, method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    }, async res => {
      try {
        let text = ''
        for await (const part of res.setEncoding('utf8')) text += part
        resolve({ status: res.statusCode, text })
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject).end(JSON.stringify(body))
  })
}

/** Fragt das laufende Typenook nach dem Projekt im angegebenen oder aktuellen Ordner. Für die Befehle der KI-Werkzeuge. */
export async function ask(what) {
  const config = loadConfig()
  const { token } = await readJson(path.join(config.system, 'sitzung.json'), {})
  if (!token) throw new Error(STOPPED)
  const { status, text } = await request(config, token, what, { ordner: path.resolve(process.argv[2] ?? '.') }).catch(error => {
    if (error.code === 'ECONNREFUSED') throw new Error(STOPPED)
    if (error.code === 'EPERM' || error.code === 'EACCES') throw new Error('Die Verbindung zu 127.0.0.1 ist gesperrt, vermutlich durch die Sandbox des KI-Werkzeugs. Dieser Befehl muss außerhalb davon laufen.')
    throw new Error(`Keine Antwort von Typenook (${error.code ?? error.message}).`)
  })
  if (status !== 200) {
    let message = text
    try {
      message = JSON.parse(text).message
    } catch {}
    throw new Error(message)
  }
  return JSON.parse(text)
}

export function fail(error) {
  console.error(error.message)
  process.exitCode = 2
}
