'use strict'
// Malicious / phishing site protection.
// Bundled host lists (URLhaus malicious hosts + phishing filter) are checked
// before a top level navigation is allowed.
const fs = require('fs')
const path = require('path')
const { parseHostsFile } = require('./adblock')

class Safety {
  constructor({ assetsDir }) {
    this.assetsDir = assetsDir
    this.bad = new Set()
    this.ready = false
    this.count = 0
  }

  async init() {
    for (const f of ['mal-hosts.txt', 'phish-hosts.txt']) {
      const p = path.join(this.assetsDir, f)
      if (!fs.existsSync(p)) continue
      const set = parseHostsFile(p)
      for (const h of set) this.bad.add(h)
    }
    this.count = this.bad.size
    this.ready = true
    return { hosts: this.count }
  }

  isBad(hostname) {
    if (!hostname) return false
    let h = hostname.toLowerCase()
    if (this.bad.has(h)) return true
    let idx = h.indexOf('.')
    while (idx > 0) {
      h = h.slice(idx + 1)
      if (this.bad.has(h)) return true
      idx = h.indexOf('.')
    }
    return false
  }

  check(urlStr) {
    try {
      const u = new URL(urlStr)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
      return this.isBad(u.hostname)
    } catch (e) { return false }
  }
}

module.exports = { Safety }
