'use strict'
// Built-in download manager: real file downloads with progress, speed, ETA,
// pause / resume (HTTP Range), cancel, automatic resume after a dropped
// connection, duplicate detection and no per-file prompt by default.
const fs = require('fs')
const path = require('path')
const { net, shell } = require('electron')

function humanBytes(n) {
  if (!n && n !== 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`
}

function safeName(name) {
  let n = (name || '').split(/[?#]/)[0]
  try { n = decodeURIComponent(n) } catch (e) {}
  n = n.replace(/[\\/:*?"<>|\r\n]+/g, '_').trim()
  if (!n || n === '.' || n === '..') n = 'download'
  return n.slice(0, 160)
}

class Downloads {
  constructor({ store, getSettings, onChange, promptSave }) {
    this.store = store
    this.getSettings = getSettings
    this.onChange = onChange || (() => {})
    this.promptSave = promptSave || null
    this.items = new Map()
    this.seq = 1
    this.lastEmit = 0
  }

  list() {
    return [...this.items.values()].map((it) => ({
      id: it.id,
      url: it.url,
      name: it.name,
      path: it.path,
      state: it.state,
      received: it.received,
      total: it.total,
      percent: it.total ? Math.min(100, Math.round((it.received / it.total) * 1000) / 10) : (it.percent || 0),
      speed: it.speedLabel,
      eta: it.etaLabel,
      error: it.error,
      kind: it.kind || 'file',
      duplicate: !!it.duplicate,
      sizeLabel: humanBytes(it.total || it.received)
    }))
  }

  emit(force) {
    const now = Date.now()
    if (!force && now - this.lastEmit < 250) return
    this.lastEmit = now
    this.onChange(this.list())
  }

  addExternal({ url, name, kind = 'media' }) {
    const item = {
      id: 'x' + this.seq++,
      url,
      name: name || 'تحميل',
      path: '',
      state: 'downloading',
      received: 0,
      total: 0,
      percent: 0,
      speedLabel: '',
      etaLabel: '',
      kind,
      external: true,
      error: ''
    }
    this.items.set(item.id, item)
    this.emit(true)
    return item.id
  }

  updateExternal(id, patch) {
    const item = this.items.get(id)
    if (!item) return
    Object.assign(item, patch)
    if (patch.state === 'done' || patch.state === 'error') this.emit(true)
    else this.emit()
  }

  uniquePath(dir, name) {
    let target = path.join(dir, name)
    if (!fs.existsSync(target)) return target
    const ext = path.extname(name)
    const base = path.basename(name, ext)
    let i = 1
    while (fs.existsSync(target)) {
      target = path.join(dir, `${base} (${i})${ext}`)
      i++
      if (i > 500) break
    }
    return target
  }

  add({ url, session, suggestedName, tabId }) {
    const settings = this.getSettings()
    const dir = settings.downloadDir
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) {}
    let name = safeName(suggestedName || '')
    if (!name || name === 'download') {
      try { name = safeName(path.basename(new URL(url).pathname)) || 'download' } catch (e) { name = 'download' }
    }
    const dest = this.uniquePath(dir, name)
    const item = {
      id: 'd' + this.seq++,
      url,
      name: path.basename(dest),
      path: dest,
      part: dest + '.part',
      state: 'downloading',
      received: 0,
      total: 0,
      speedLabel: '',
      etaLabel: '',
      error: '',
      tabId,
      session,
      req: null,
      lastBytes: 0,
      lastTime: Date.now(),
      retries: 0,
      duplicate: this.store.data.downloadLog.some((d) => d.url === url)
    }
    this.items.set(item.id, item)
    this.emit(true)
    // "ask before download" / auto download off → let the user choose the file
    if ((settings.askDownload || settings.autoDownload === false) && this.promptSave) {
      item.state = 'waiting'
      this.emit(true)
      Promise.resolve(this.promptSave(item.name)).then((chosen) => {
        if (!chosen) { item.state = 'cancelled'; this.emit(true); return }
        item.path = chosen
        item.part = chosen + '.part'
        item.name = path.basename(chosen)
        item.state = 'downloading'
        this.emit(true)
        this._start(item, 0)
      }).catch(() => { item.state = 'cancelled'; this.emit(true) })
      return item.id
    }
    this._start(item, 0)
    return item.id
  }

  _start(item, offset) {
    if (!item.session) return
    const headers = {}
    if (offset > 0) headers.Range = `bytes=${offset}-`
    let req
    try {
      req = net.request({ method: 'GET', url: item.url, session: item.session, redirect: 'follow' })
    } catch (e) {
      item.state = 'error'
      item.error = e.message
      this.emit(true)
      return
    }
    item.req = req
    item.gotResponse = false
    item.lastStallBytes = item.received
    for (const [k, v] of Object.entries(headers)) req.setHeader(k, v)
    // a server that never answers must not hang the download forever
    const connectTimer = setTimeout(() => {
      if (!item.gotResponse && item.state === 'downloading') {
        try { req.abort() } catch (e) {}
      }
    }, 30000)
    // stall watchdog: no new bytes for 60s → abort and let the resume path retry
    const stallTimer = setInterval(() => {
      if (item.state !== 'downloading') { clearInterval(stallTimer); return }
      if (item.received > item.lastStallBytes) { item.lastStallBytes = item.received; return }
      if (item.gotResponse) { try { req.abort() } catch (e) {} }
      clearInterval(stallTimer)
    }, 15000)
    req.on('response', (res) => {
      item.gotResponse = true
      const status = res.statusCode
      if (status >= 400) {
        item.state = 'error'
        item.error = `السيرفر رجّع ${status}`
        this.emit(true)
        return
      }
      const len = parseInt(res.headers['content-length'] || '0', 10) || 0
      item.total = len + offset
      // Use the server's filename when it gives one and we guessed
      const cd = res.headers['content-disposition']
      if (cd && (!item.namedByServer)) {
        const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd[0] || cd)
        if (m && m[1]) {
          const better = safeName(m[1])
          if (better && better !== item.name) {
            const dir = path.dirname(item.path)
            const np = this.uniquePath(dir, better)
            try { if (fs.existsSync(item.part)) fs.renameSync(item.part, np + '.part') } catch (e) {}
            item.path = np
            item.part = np + '.part'
            item.name = path.basename(np)
            item.namedByServer = true
          }
        }
      }
      const out = fs.createWriteStream(item.part, { flags: offset > 0 ? 'a' : 'w' })
      res.on('data', (chunk) => {
        item.received += chunk.length
        out.write(chunk)
        const now = Date.now()
        const dt = (now - item.lastTime) / 1000
        if (dt >= 0.4) {
          const bps = (item.received - item.lastBytes) / dt
          item.speedLabel = humanBytes(bps) + '/ث'
          const remain = item.total ? (item.total - item.received) / Math.max(bps, 1) : 0
          item.etaLabel = remain ? this._fmtEta(remain) : ''
          item.lastBytes = item.received
          item.lastTime = now
          this.emit()
        }
      })
      res.on('end', () => {
        clearInterval(stallTimer)
        clearTimeout(connectTimer)
        out.end(() => {
          if (item.state === 'cancelled' || item.state === 'paused') return
          try {
            fs.renameSync(item.part, item.path)
          } catch (e) {
            item.state = 'error'
            item.error = 'مش قادر أحفظ الملف: ' + e.message
            this.emit(true)
            return
          }
          item.state = 'done'
          item.received = item.total || item.received
          this.store.logDownload({ url: item.url, name: item.name, path: item.path, ts: Date.now() })
          this.emit(true)
        })
      })
      res.on('error', (e) => { clearInterval(stallTimer); clearTimeout(connectTimer); this._fail(item, e) })
    })
    req.on('error', (e) => { clearTimeout(connectTimer); this._fail(item, e) })
    req.end()
  }

  _fmtEta(sec) {
    sec = Math.round(sec)
    if (sec < 60) return `${sec} ث`
    const m = Math.floor(sec / 60)
    const s = sec % 60
    if (m < 60) return `${m}:${String(s).padStart(2, '0')} د`
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} س`
  }

  _fail(item, e) {
    if (item.state === 'cancelled' || item.state === 'paused') return
    const partial = fs.existsSync(item.part) ? fs.statSync(item.part).size : 0
    // Automatic resume after a dropped connection (Android parity).
    if (partial > 0 && item.retries < 4) {
      item.retries++
      item.received = partial
      item.error = ''
      setTimeout(() => this._start(item, partial), 800 * item.retries)
      this.emit(true)
      return
    }
    item.state = 'error'
    item.error = e && e.message ? e.message : 'التحميل فشل'
    this.emit(true)
  }

  pause(id) {
    const item = this.items.get(id)
    if (!item || item.state !== 'downloading') return
    item.state = 'paused'
    try { item.req && item.req.abort() } catch (e) {}
    this.emit(true)
  }

  resume(id) {
    const item = this.items.get(id)
    if (!item || item.state !== 'paused') return
    const partial = fs.existsSync(item.part) ? fs.statSync(item.part).size : 0
    item.state = 'downloading'
    item.received = partial
    item.lastBytes = partial
    item.lastTime = Date.now()
    item.retries = 0
    this._start(item, partial)
    this.emit(true)
  }

  cancel(id) {
    const item = this.items.get(id)
    if (!item) return
    item.state = 'cancelled'
    try { item.req && item.req.abort() } catch (e) {}
    try { if (fs.existsSync(item.part)) fs.unlinkSync(item.part) } catch (e) {}
    this.emit(true)
  }

  remove(id) {
    const item = this.items.get(id)
    if (!item) return
    if (item.state === 'downloading') this.cancel(id)
    this.items.delete(id)
    this.emit(true)
  }

  open(id) {
    const item = this.items.get(id)
    if (item && item.state === 'done') shell.openPath(item.path)
  }

  reveal(id) {
    const item = this.items.get(id)
    if (item) shell.showItemInFolder(item.path)
  }
}

module.exports = { Downloads, humanBytes }
