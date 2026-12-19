'use strict'
// Persistent app data: settings, history, bookmarks, download log.
const fs = require('fs')
const path = require('path')

const DEFAULTS = {
  settings: {
    searchEngine: 'google',
    homeUrl: 'https://www.google.com/',
    httpsOnly: true,
    blockThirdPartyCookies: true,
    blockImages: false,
    desktopMode: false,
    adblock: true,
    maliciousProtection: true,
    askDownload: false,
    autoDownload: true,
    downloadDir: '',
    theme: 'dark',
    floatButton: true,
    allowedSites: [],
    userscripts: []
  },
  history: [],
  bookmarks: [],
  downloadLog: []
}

function clone(o) { return JSON.parse(JSON.stringify(o)) }

class Store {
  constructor(dir) {
    this.dir = dir
    this.file = path.join(dir, 'egybrowser.json')
    this.data = clone(DEFAULTS)
    this._timer = null
    this.load()
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.data = Object.assign(clone(DEFAULTS), raw)
      this.data.settings = Object.assign(clone(DEFAULTS.settings), raw.settings || {})
      for (const k of ['history', 'bookmarks', 'downloadLog']) {
        if (!Array.isArray(this.data[k])) this.data[k] = []
      }
    } catch (e) { /* first run */ }
  }

  save() {
    if (this._timer) return
    this._timer = setTimeout(() => {
      this._timer = null
      this.saveNow()
    }, 400)
  }

  saveNow() {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const tmp = this.file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(this.data))
      fs.renameSync(tmp, this.file)
    } catch (e) { console.error('store save failed', e) }
  }

  get settings() { return this.data.settings }

  setSetting(key, value) {
    this.data.settings[key] = value
    this.save()
  }

  addHistory(entry) {
    const h = this.data.history
    const last = h[h.length - 1]
    if (last && last.url === entry.url && Date.now() - last.ts < 3000) return
    h.push(entry)
    if (h.length > 4000) h.splice(0, h.length - 4000)
    this.save()
  }

  clearHistory() {
    this.data.history = []
    this.save()
  }

  deleteHistory(id) {
    this.data.history = this.data.history.filter((x) => x.id !== id)
    this.save()
  }

  toggleBookmark(entry) {
    const b = this.data.bookmarks
    const i = b.findIndex((x) => x.url === entry.url)
    if (i >= 0) { b.splice(i, 1); this.save(); return false }
    b.unshift(entry)
    this.save()
    return true
  }

  isBookmarked(url) { return this.data.bookmarks.some((x) => x.url === url) }

  clearBookmarks() { this.data.bookmarks = []; this.save() }

  logDownload(entry) {
    this.data.downloadLog.unshift(entry)
    if (this.data.downloadLog.length > 1500) this.data.downloadLog.length = 1500
    this.save()
  }
}

module.exports = { Store, DEFAULTS }
