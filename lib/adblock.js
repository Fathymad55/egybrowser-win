'use strict'
// Ad / tracker blocking engine.
// Network rules come from EasyList + EasyPrivacy (bundled at build time),
// plus a large host list (StevenBlack style) for parity with the Android app.
const fs = require('fs')
const path = require('path')
const { ElectronBlocker, Request } = require('@ghostery/adblocker-electron')

const TYPE_MAP = {
  mainFrame: 'document',
  subFrame: 'subdocument',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'font',
  object: 'object',
  xhr: 'xmlhttprequest',
  ping: 'ping',
  cspReport: 'csp_report',
  media: 'media',
  webSocket: 'websocket',
  other: 'other'
}

function parseHostsFile(file) {
  const set = new Set()
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch (e) { return set }
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s || s[0] === '#') continue
    // hosts format: "0.0.0.0 domain"  |  plain domain
    let host = s
    const parts = s.split(/\s+/)
    if (parts.length >= 2) host = parts[1]
    host = host.toLowerCase().replace(/^\.+/, '')
    if (!host || host === 'localhost' || !host.includes('.')) continue
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) continue
    set.add(host)
  }
  return set
}

class AdBlocker {
  constructor({ assetsDir, cacheDir }) {
    this.assetsDir = assetsDir
    this.cacheDir = cacheDir
    this.engine = null
    this.hosts = new Set()
    this.ready = false
    this.stats = { filters: 0, hosts: 0 }
    this.fromCache = false
  }

  async init() {
    const lists = ['easylist.txt', 'easyprivacy.txt']
      .map((f) => path.join(this.assetsDir, f))
      .filter((f) => fs.existsSync(f))
    const cacheFile = path.join(this.cacheDir, 'adblock-engine.bin')
    try {
      if (fs.existsSync(cacheFile)) {
        this.engine = ElectronBlocker.deserialize(new Uint8Array(fs.readFileSync(cacheFile)))
        this.fromCache = true
      }
    } catch (e) { this.engine = null }
    if (!this.engine) {
      const text = lists.map((f) => fs.readFileSync(f, 'utf8')).join('\n')
      this.engine = ElectronBlocker.parse(text)
      try {
        fs.mkdirSync(this.cacheDir, { recursive: true })
        fs.writeFileSync(cacheFile, Buffer.from(this.engine.serialize()))
      } catch (e) { /* cache is an optimisation only */ }
    }
    this.hosts = parseHostsFile(path.join(this.assetsDir, 'adhosts.txt'))
    this.stats = {
      filters: lists.length ? lists.reduce((n, f) => n + fs.readFileSync(f, 'utf8').split('\n').length, 0) : 0,
      hosts: this.hosts.size
    }
    this.ready = true
    return this.stats
  }

  hostBlocked(host) {
    if (!host) return false
    host = host.toLowerCase()
    if (this.hosts.has(host)) return true
    // check parent domains for subdomains of a blocked host
    let idx = host.indexOf('.')
    while (idx > 0) {
      host = host.slice(idx + 1)
      if (this.hosts.has(host)) return true
      idx = host.indexOf('.')
    }
    return false
  }

  match({ url, type, sourceUrl }) {
    if (!this.engine) return { match: false }
    try {
      const req = Request.fromRawDetails({
        url,
        type: TYPE_MAP[type] || 'other',
        sourceUrl: sourceUrl || ''
      })
      return this.engine.match(req, false) || { match: false }
    } catch (e) {
      return { match: false }
    }
  }
}

module.exports = { AdBlocker, parseHostsFile }
