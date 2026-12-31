// Ersetzt socket.io im Browser. Bildet nur nach, was SocketIoShim.js (Variante V2) davon benutzt.
;(function () {
  // Hinweis, wenn sich gleichzeitige Änderungen nicht sauber zusammenführen ließen. Er bleibt, bis man ihn schließt.
  function showNotice(text) {
    const message = document.createElement('p')
    message.textContent = text
    const open = document.querySelector('.lokal-hinweis:not(#lokal-einrichtung)')
    if (open) return open.prepend(message)
    const box = document.createElement('div')
    box.className = 'lokal-hinweis'
    box.setAttribute('role', 'alert')
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = 'Verstanden'
    button.onclick = () => box.remove()
    box.append(message, button)
    document.body.append(box)
  }

  // TeX richtet sich nach dem ersten Start einmal ein. Ohne Erklärung sähe die lange Wartezeit wie ein Fehler aus.
  function showSetup(running) {
    document.getElementById('lokal-einrichtung')?.remove()
    if (!running) return
    const box = Object.assign(document.createElement('div'), { id: 'lokal-einrichtung', className: 'lokal-hinweis' })
    box.setAttribute('role', 'status')
    box.append(
      Object.assign(document.createElement('strong'), { textContent: 'TeX wird einmalig eingerichtet' }),
      Object.assign(document.createElement('p'), { textContent: 'Das kann einige Minuten dauern. Dein PDF erscheint danach von selbst, und künftig geht das Kompilieren schnell.' })
    )
    document.body.append(box)
  }

  class Socket {
    constructor(url) {
      this.url = url
      this.handlers = new Map()
      this.pending = new Map()
      this.nextId = 1
      this.connected = false
      this.io = { engine: { id: undefined, transport: { name: 'websocket' } } }
      // Der Shim ersetzt frisch erzeugte Sockets und zieht ihre Handler ab. Solche verbinden sich nicht.
      setTimeout(() => {
        if (this.handlers.size && !this.closed) this.open()
      }, 0)
    }

    on(event, handler) {
      if (!this.handlers.has(event)) this.handlers.set(event, [])
      this.handlers.get(event).push(handler)
    }

    removeListener(event, handler) {
      const list = this.handlers.get(event)
      const index = list ? list.indexOf(handler) : -1
      if (index >= 0) list.splice(index, 1)
      if (list && !list.length) this.handlers.delete(event)
    }

    fire(event, args) {
      for (const handler of [...(this.handlers.get(event) || [])]) handler(...args)
    }

    open() {
      const ws = (this.ws = new WebSocket(this.url))
      ws.onmessage = ({ data }) => {
        const message = JSON.parse(data)
        if (message.hallo) {
          this.id = this.io.engine.id = message.hallo
          this.connected = true
          this.fire('connect', [])
        } else if (message.r) {
          const callback = this.pending.get(message.r)
          this.pending.delete(message.r)
          if (callback) callback(...message.a)
        } else if (message.e === 'hinweis') showNotice(message.a[0])
        else if (message.e === 'einrichtung') showSetup(message.a[0])
        else this.fire(message.e, message.a)
      }
      ws.onclose = () => {
        const was = this.connected
        this.connected = false
        this.pending.clear()
        showSetup(false)
        if (this.closed && !was) return
        if (was) this.fire('disconnect', [])
        else this.fire('connect_error', [new Error('connect failed')])
      }
    }

    emit(event, ...args) {
      if (!this.connected) return
      const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
      const id = callback ? this.nextId++ : undefined
      if (id) this.pending.set(id, callback)
      this.ws.send(JSON.stringify({ e: event, a: args, i: id }))
    }

    disconnect() {
      this.closed = true
      if (this.ws) this.ws.close()
    }
  }

  window.io = {
    Manager: (origin, options) => ({
      socket: () => new Socket(`${origin.replace(/^http/, 'ws')}${options.path}?${options.query}`),
    }),
  }
})()
