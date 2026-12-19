'use strict'
// Build-time asset preparation: ad host list + malicious/phishing host lists.
// Run before packaging (CI and locally). Fails loudly if a list looks empty.
const fs = require('fs')
const path = require('path')
const https = require('https')

const ASSETS = path.join(__dirname, '..', 'assets')
fs.mkdirSync(ASSETS, { recursive: true })

function get(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects ' + url))
    https.get(url, { headers: { 'user-agent': 'egybrowser-build/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        return get(res.headers.location, redirects + 1).then(resolve, reject)
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`))
      }
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (d) => { data += d })
      res.on('end', () => resolve(data))
    }).on('error', reject)
  })
}

function domainsFromHosts(text) {
  const out = new Set()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line[0] === '#') continue
    const parts = line.split(/\s+/)
    const host = (parts.length >= 2 ? parts[1] : parts[0]).toLowerCase()
    if (!host.includes('.') || host === 'localhost') continue
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) continue
    if (/^[0-9a-f:]+$/.test(host)) continue
    out.add(host)
  }
  return out
}

async function main() {
  const ads = await get('https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts')
  const adSet = domainsFromHosts(ads)
  fs.writeFileSync(path.join(ASSETS, 'adhosts.txt'), [...adSet].sort().join('\n'))
  console.log('adhosts.txt', adSet.size, 'hosts')

  const mal = await get('https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-hosts.txt')
  fs.writeFileSync(path.join(ASSETS, 'mal-hosts.txt'), mal)
  console.log('mal-hosts.txt', mal.split('\n').length, 'lines')

  let phish = ''
  try {
    phish = await get('https://malware-filter.gitlab.io/malware-filter/phishing-filter-hosts.txt')
    fs.writeFileSync(path.join(ASSETS, 'phish-hosts.txt'), phish)
    console.log('phish-hosts.txt', phish.split('\n').length, 'lines')
  } catch (e) {
    console.log('phishing list unavailable:', e.message)
  }

  for (const f of ['easylist.txt', 'easyprivacy.txt']) {
    const p = path.join(ASSETS, f)
    if (fs.existsSync(p) && fs.statSync(p).size > 100000) {
      console.log(f, 'present', fs.statSync(p).size, 'bytes')
      continue
    }
    const url = f === 'easylist.txt'
      ? 'https://easylist.to/easylist/easylist.txt'
      : 'https://easylist.to/easylist/easyprivacy.txt'
    const text = await get(url)
    if (text.split('\n').length < 1000) throw new Error('filter list too small: ' + url)
    fs.writeFileSync(p, text)
    console.log(f, 'downloaded', text.length, 'bytes')
  }

  if (adSet.size < 10000) throw new Error('ad host list too small: ' + adSet.size)
}

main().catch((e) => { console.error('asset fetch failed:', e.message); process.exit(1) })
