'use strict'
// yt-dlp engine: format listing + downloads for YouTube and other supported sites.
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const PROGRESS_RE = /\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+)([KMGTP]?i?B)(?:\s+at\s+([\d.]+)([KMGTP]?i?B)\/s)?(?:\s+ETA\s+([\d:]+))?/

function humanBytes(n) {
  if (!n && n !== 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`
}

class YtDlp {
  constructor({ binPath, getDownloadDir }) {
    this.binPath = binPath
    this.getDownloadDir = getDownloadDir
    this.jobs = new Map()
    this.seq = 1
  }

  available() {
    return !!(this.binPath && fs.existsSync(this.binPath))
  }

  _spawn(args) {
    return spawn(this.binPath, args, { windowsHide: true })
  }

  version() {
    return new Promise((resolve) => {
      if (!this.available()) return resolve('')
      let out = ''
      const p = this._spawn(['--version'])
      p.stdout.on('data', (d) => { out += d.toString() })
      p.on('error', () => resolve(''))
      p.on('close', () => resolve(out.trim()))
      setTimeout(() => { try { p.kill() } catch (e) {} resolve(out.trim()) }, 20000)
    })
  }

  listFormats(url, { timeout = 60000 } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.available()) return reject(new Error('محرك yt-dlp مش موجود في النسخة دي'))
      const args = ['-J', '--no-playlist', '--no-warnings', '--no-check-certificates', url]
      const p = this._spawn(args)
      let out = ''
      let err = ''
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        try { p.kill() } catch (e) {}
        reject(new Error('المحرك خد وقت أطول من اللازم — جرّب تاني'))
      }, timeout)
      p.stdout.on('data', (d) => { out += d.toString() })
      p.stderr.on('data', (d) => { err += d.toString() })
      p.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); reject(e) })
      p.on('close', (code) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (!out.trim()) {
          return reject(new Error((err || 'الموقع مارجّعش جودات للرابط ده').split('\n').slice(-3).join(' ').trim()))
        }
        let info
        try { info = JSON.parse(out) } catch (e) { return reject(new Error('رد المحرك مش مفهوم')) }
        resolve(this._normalize(info))
      })
    })
  }

  _normalize(info) {
    const formats = (info.formats || []).filter((f) => {
      if (!f.format_id) return false
      if (f.ext === 'mhtml') return false
      if (f.vcodec === 'none' && f.acodec === 'none') return false
      if ((f.format_note || '').toLowerCase().includes('storyboard')) return false
      return true
    })
    const map = formats.map((f) => {
      const hasV = f.vcodec && f.vcodec !== 'none'
      const hasA = f.acodec && f.acodec !== 'none'
      const kind = hasV && hasA ? 'both' : hasV ? 'video' : 'audio'
      return {
        id: f.format_id,
        kind,
        ext: f.ext,
        height: f.height || 0,
        width: f.width || 0,
        fps: f.fps || 0,
        abr: f.abr || 0,
        tbr: f.tbr || 0,
        vcodec: f.vcodec || '',
        acodec: f.acodec || '',
        note: f.format_note || '',
        size: f.filesize || f.filesize_approx || 0,
        label: ''
      }
    })
    for (const f of map) {
      if (f.kind === 'audio') {
        f.label = `صوت ${f.ext.toUpperCase()}${f.abr ? ' · ' + Math.round(f.abr) + 'kbps' : ''}`
      } else {
        const h = f.height ? `${f.height}p` : (f.note || f.ext)
        const fps = f.fps && f.fps > 30 ? `${Math.round(f.fps)}fps` : ''
        f.label = `${h}${fps ? ' · ' + fps : ''} · ${f.ext.toUpperCase()}${f.kind === 'video' ? ' · فيديو بس' : ' · صوت وصورة'}`
      }
      if (f.size) f.sizeLabel = humanBytes(f.size)
    }
    // best of each kind first
    const score = (f) => (f.height || 0) * 1000 + (f.tbr || f.abr || 0)
    const both = map.filter((f) => f.kind === 'both').sort((a, b) => score(b) - score(a)).slice(0, 8)
    const video = map.filter((f) => f.kind === 'video').sort((a, b) => score(b) - score(a)).slice(0, 8)
    const audio = map.filter((f) => f.kind === 'audio').sort((a, b) => (b.abr || b.tbr) - (a.abr || a.tbr)).slice(0, 5)
    return {
      url: info.webpage_url || info.original_url || '',
      title: info.title || '',
      duration: info.duration || 0,
      thumbnail: info.thumbnail || '',
      uploader: info.uploader || '',
      formats: [...both, ...video, ...audio]
    }
  }

  download({ url, formatId, title, onProgress, onDone, onError }) {
    if (!this.available()) throw new Error('محرك yt-dlp مش موجود')
    const id = 'yt' + this.seq++
    const dir = this.getDownloadDir()
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) {}
    const args = [
      '-f', formatId ? formatId + '/best' : 'best',
      '--no-playlist',
      '--newline',
      '--no-warnings',
      '--no-check-certificates',
      '--no-mtime',
      '-c',
      '-o', path.join(dir, '%(title).80B [%(id)s].%(ext)s'),
      '--print', 'after_move:filepath',
      url
    ]
    const p = this._spawn(args)
    const job = { id, proc: p, cancelled: false, dest: '', percent: 0, speed: '', eta: '', size: 0, lastAt: Date.now() }
    this.jobs.set(id, job)
    const stall = setInterval(() => {
      if (!this.jobs.has(id)) { clearInterval(stall); return }
      if (Date.now() - job.lastAt > 120000) {
        clearInterval(stall)
        job.cancelled = true
        try { p.kill() } catch (e) {}
        this.jobs.delete(id)
        if (onError) onError({ id, error: 'المحرك وقف يستجيب — التحميل اتلغى. جرّب تاني.' })
      }
    }, 20000)
    let buf = ''
    p.stdout.on('data', (d) => {
      buf += d.toString()
      const lines = buf.split(/\r?\n/)
      buf = lines.pop()
      for (const line of lines) {
        job.lastAt = Date.now()
        const m = line.match(PROGRESS_RE)
        if (m) {
          job.percent = parseFloat(m[1])
          job.size = parseFloat(m[2])
          job.sizeUnit = m[3]
          job.speed = m[4] ? `${m[4]} ${m[5]}` : ''
          job.eta = m[6] || ''
          if (onProgress) onProgress({ id, percent: job.percent, speed: job.speed, eta: job.eta, sizeLabel: `${m[2]} ${m[3]}` })
        } else if (line.includes('Destination:') || /^\/|^[A-Za-z]:\\/.test(line.trim())) {
          const p2 = line.replace('[download] Destination:', '').trim()
          if (p2) job.dest = p2
        }
      }
    })
    let err = ''
    p.stderr.on('data', (d) => { err += d.toString() })
    p.on('error', (e) => { if (onError) onError({ id, error: e.message }) })
    p.on('close', (code) => {
      clearInterval(stall)
      this.jobs.delete(id)
      if (job.cancelled) return
      if (code === 0) {
        if (onDone) onDone({ id, path: job.dest, title })
      } else {
        const msg = (err || '').split('\n').filter(Boolean).slice(-2).join(' ').trim() || `المحرك رجع كود ${code}`
        if (onError) onError({ id, error: msg })
      }
    })
    return id
  }

  cancel(id) {
    const job = this.jobs.get(id)
    if (!job) return false
    job.cancelled = true
    try { job.proc.kill() } catch (e) {}
    this.jobs.delete(id)
    return true
  }
}

module.exports = { YtDlp, humanBytes }
