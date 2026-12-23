// Classic inline bootstrap. Keep the emitted bytes independent of the candidate.
;(() => {
  const desk = document.documentElement.dataset.desk
  if (!desk || parent === window) return
  const nonce = crypto.randomUUID()
  let notify = (kind: string, data?: [string, string][]) =>
    parent.postMessage(data ? { kind, nonce, data } : { kind, nonce }, desk)
  const encoder = new TextEncoder()

  /** Read only this origin's local data. Reject an oversized snapshot as a whole. */
  function observe(kind = 'snapshot'): void {
    try {
      if (localStorage.length > 64) throw Error()
      const data: [string, string][] = []
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key === null) throw Error()
        const value = localStorage.getItem(key)
        if (value === null || value.length + key.length > 65536) throw Error()
        data.push([key, value])
      }
      data.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      if (encoder.encode(JSON.stringify(data)).length > 65536) throw Error()
      notify(kind, data)
    } catch {
      notify('storage_error')
    }
  }

  /** Check the sealed script before creating the one allowed script element. */
  async function install(script: string): Promise<void> {
    const bytes = encoder.encode(script)
    if (bytes.length > 65536 + 256 || /[\uD800-\uDFFF]/u.test(script)) throw Error()
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    const hash = Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('')
    if (location.pathname !== '/shell/' + hash) throw Error()
    let failed = false
    const fail = () => {
      failed = true
      notify('error')
    }
    window.addEventListener('error', fail)
    window.addEventListener('unhandledrejection', fail)
    document.addEventListener('securitypolicyviolation', (event) => {
      if (event.effectiveDirective.startsWith('script-src')) fail()
    })
    const element = document.createElement('script')
    element.textContent = script
    document.body.append(element)
    setTimeout(() => {
      if (failed) return
      if (!document.getElementById('app')?.hasChildNodes()) return notify('empty')
      notify('started')
      setInterval(() => notify('alive'), 1500)
    }, 50)
  }

  // On a hosted origin the sandbox has no native storage. Each document owns one
  // private channel and a bounded copy. Only the desk can persist that copy.
  if (document.documentElement.dataset.hosted === 'true') {
    if (self.origin !== 'null') return
    const channel = new MessageChannel()
    const send = channel.port1.postMessage.bind(channel.port1)
    notify = (kind, data) => send(data ? { kind, nonce, data } : { kind, nonce })
    const values = new Map<string, string>()
    let frozen = false
    let installed = false
    function mutate(key?: string, value?: string): void {
      if (frozen) throw new DOMException('Preview paused', 'InvalidStateError')
      const next = new Map(values)
      if (key === undefined) next.clear()
      else if (value === undefined) next.delete(key)
      else next.set(key, value)
      if (next.size > 64 || encoder.encode(JSON.stringify([...next])).length > 65536)
        throw new DOMException('Preview storage full', 'QuotaExceededError')
      values.clear()
      for (const [k, v] of next) values.set(k, v)
      observe()
    }
    const storage: Storage = {
      get length() {
        return values.size
      },
      key: (i: number) => [...values.keys()][i] ?? null,
      getItem: (k: string) => values.get(String(k)) ?? null,
      setItem: (k: string, v: string) => mutate(String(k), String(v)),
      removeItem: (k: string) => mutate(String(k)),
      clear: () => mutate(),
    }
    Object.defineProperty(window, 'localStorage', { value: Object.freeze(storage) })
    channel.port1.onmessage = ({ data: msg }) => {
      if (msg?.nonce !== nonce) return
      if (installed && msg.kind === 'readback') {
        if (msg.pause) frozen = true
        observe('readback')
      } else if (!installed && msg.kind === 'run' && typeof msg.script === 'string') {
        installed = true
        for (const [k, v] of msg.data) values.set(k, v)
        void install(msg.script).catch(() => notify('error'))
      }
    }
    window.addEventListener(
      'load',
      () => {
        parent.postMessage({ kind: 'hello', nonce }, desk, [channel.port2])
      },
      { once: true },
    )
    return
  }

  if (location.pathname === '/observe') {
    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== parent || event.origin !== desk || event.data?.nonce !== nonce) return
      if (event.data.kind === 'readback') {
        observe('readback')
        return
      }
      if (event.data.kind === 'seed') {
        try {
          if (localStorage.length || !Array.isArray(event.data.data)) throw Error()
          for (const [key, value] of event.data.data) localStorage.setItem(key, value)
          observe('seeded')
        } catch {
          notify('storage_error')
        }
        return
      }
      if (event.data.kind !== 'retire') return
      try {
        localStorage.clear()
        notify(localStorage.length === 0 ? 'retired' : 'storage_error')
      } catch {
        notify('storage_error')
      }
    })
    window.addEventListener('storage', () => observe())
    observe()
    return
  }
  function receive(event: MessageEvent): void {
    if (event.source !== parent || event.origin !== desk || event.data?.nonce !== nonce) return
    window.removeEventListener('message', receive)
    const message = event.data
    if (
      message.kind !== 'run' ||
      Object.keys(message).length !== 3 ||
      typeof message.script !== 'string' ||
      message.script.length > 65792
    )
      return notify('error')
    void install(message.script).catch(() => notify('error'))
  }
  window.addEventListener('message', receive)
  window.addEventListener('load', () => notify('hello'), { once: true })
})()
