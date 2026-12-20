'use strict'
// EGY Browser for Windows — main process.
// Tabs, ad blocking, malicious-site protection, incognito, built-in download
// manager (files) and a real yt-dlp engine for YouTube and other sites.
const {
  app, BaseWindow, WebContentsView, ipcMain, session, shell, dialog,
  clipboard, Menu, nativeTheme, webContents, net
} = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const crypto = require('crypto')

const { Store } = require('./lib/store')
const { AdBlocker } = require('./lib/adblock')
const { Safety } = require('./lib/safety')
const { YtDlp } = require('./lib/ytdlp')
const { Downloads, humanBytes } = require('./lib/downloads')
const { spawn } = require('child_process')

const TABBAR_H = 40
const TOOLBAR_H = 48
const CHROME_H = TABBAR_H + TOOLBAR_H

const SELFTEST = process.argv.includes('--selftest')
const BOOT_T0 = Date.now()
const timings = {}

const SEARCH = {
  google: 'https://www.google.com/search?q=',
  bing: 'https://www.bing.com/search?q=',
  duckduckgo: 'https://duckduckgo.com/?q=',
  yahoo: 'https://search.yahoo.com/search?p='
}

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

let win = null
let chromeView = null
let store = null
let blocker = null
let safety = null
let ytdlp = null
let downloads = null

const tabs = new Map()
let activeId = null
let nextTabId = 1
let panel = null
let findState = { active: false, text: '', matches: 0, current: 0 }
let findVisible = false
let mediaJobMap = new Map()
let mediaState = { tabId: null, url: '', loading: false, error: '', data: null }
const preparedSessions = new Set()
const bypassOnce = new Set()

// ---------------------------------------------------------------- utilities

function userDataFile(name) {
  return path.join(app.getPath('userData'), name)
}

function crashLog(text) {
  try {
    fs.appendFileSync(userDataFile('crash.log'), `[${new Date().toISOString()}] ${text}\n`)
  } catch (e) {}
}

function readCrashLog() {
  try {
    const t = fs.readFileSync(userDataFile('crash.log'), 'utf8')
    return t.split('\n').slice(-200).join('\n')
  } catch (e) { return '' }
}

function registrableHost(host) {
  if (!host) return ''
  const parts = host.split('.')
  if (parts.length <= 2) return host
  return parts.slice(-2).join('.')
}

function hostOf(urlStr) {
  try { return new URL(urlStr).hostname } catch (e) { return '' }
}

function normalizeInput(input, settings) {
  const text = String(input || '').trim()
  if (!text) return settings.homeUrl
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text
  if (/^(about|chrome|data|file):/i.test(text)) return text
  const looksLikeHost = /^[^\s/]+\.[^\s/]{2,}(\/|$|\?|#)/.test(text) || /^localhost(:\d+)?(\/|$)/.test(text)
  if (looksLikeHost && !text.includes(' ')) return 'https://' + text
  const engine = SEARCH[settings.searchEngine] || SEARCH.google
  return engine + encodeURIComponent(text)
}

function isHttp(urlStr) {
  try { const u = new URL(urlStr); return u.protocol === 'http:' || u.protocol === 'https:' } catch (e) { return false }
}

// ---------------------------------------------------------------- sessions

function getSession(incognito) {
  return incognito ? session.fromPartition('egy-incognito') : session.fromPartition('persist:egy-browser')
}

function tabForWebContentsId(id) {
  for (const t of tabs.values()) {
    if (t.wc && t.wc.id === id) return t
  }
  return null
}

function siteAllowed(host) {
  const list = store.settings.allowedSites || []
  const reg = registrableHost(host)
  return list.some((h) => h === host || h === reg)
}

function prepareSession(sess, key) {
  if (preparedSessions.has(key)) return
  preparedSessions.add(key)
  sess.setUserAgent(store.settings.desktopMode ? DESKTOP_UA : sess.getUserAgent())

  sess.webRequest.onBeforeRequest((details, callback) => {
    const s = store.settings
    const tab = details.webContentsId ? tabForWebContentsId(details.webContentsId) : null
    const host = hostOf(details.url)

    // HTTPS-only: upgrade top level http navigations
    if (s.httpsOnly && details.resourceType === 'mainFrame' && details.url.startsWith('http://')) {
      const h = host
      if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(h)) {
        return callback({ redirectURL: 'https://' + details.url.slice('http://'.length) })
      }
    }

    // Malicious site protection (top level)
    if (details.resourceType === 'mainFrame') {
      try {
        const u = new URL(details.url)
        const tok = u.searchParams.get('__egy')
        if (tok && tab && tab.bypass && tab.bypass.token === tok) {
          u.searchParams.delete('__egy')
          const clean = u.toString()
          bypassOnce.add(clean)
          tab.bypass = null
          return callback({ redirectURL: clean })
        }
      } catch (e) {}
      if (s.maliciousProtection && safety && safety.check(details.url) && !bypassOnce.has(details.url)) {
        const token = crypto.randomBytes(8).toString('hex')
        if (tab) {
          tab.blockedBySafety = details.url
          tab.bypass = { url: details.url, token }
          const target = details.url
          setImmediate(() => {
            try {
              tab.wc.loadFile(path.join(__dirname, 'chrome', 'blocked.html'), {
                query: { u: target, h: host, t: token }
              })
            } catch (e) { crashLog('blocked page ' + e.message) }
          })
        }
        return callback({ cancel: true })
      }
      if (bypassOnce.has(details.url)) bypassOnce.delete(details.url)
    }

    // Data saver: block images
    if (s.blockImages && details.resourceType === 'image') {
      if (tab) tab.blocked++
      return callback({ cancel: true })
    }

    // Ad blocking
    if (s.adblock && isHttp(details.url) && !siteAllowed(host)) {
      if (blocker && blocker.hostBlocked(host)) {
        if (tab) { tab.blocked++; scheduleState() }
        return callback({ cancel: true })
      }
      if (blocker && details.resourceType !== 'mainFrame') {
        const res = blocker.match({ url: details.url, type: details.resourceType, sourceUrl: details.referrer })
        if (res && (res.match || res.redirect)) {
          if (tab) { tab.blocked++; scheduleState() }
          return callback({ cancel: true })
        }
      }
    }
    callback({})
  })

  // Third-party cookie blocking: strip cookies on cross-site requests.
  sess.webRequest.onBeforeSendHeaders((details, callback) => {
    const s = store.settings
    if (!s.blockThirdPartyCookies) return callback({})
    const tab = details.webContentsId ? tabForWebContentsId(details.webContentsId) : null
    const top = tab ? registrableHost(hostOf(tab.url)) : ''
    const target = registrableHost(hostOf(details.url))
    if (top && target && top !== target && details.resourceType !== 'mainFrame') {
      const headers = Object.assign({}, details.requestHeaders)
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'cookie') delete headers[k]
      }
      return callback({ requestHeaders: headers })
    }
    callback({})
  })

  sess.on('will-download', (event, item, wc) => {
    event.preventDefault()
    const tab = wc ? tabForWebContentsId(wc.id) : null
    const url = item.getURL()
    const name = item.getFilename()
    downloads.add({ url, session: sess, suggestedName: name, tabId: tab ? tab.id : null })
  })

  sess.setPermissionRequestHandler((wc, permission, callback) => {
    const allow = ['fullscreen', 'clipboard-sanitized-write', 'media']
    callback(allow.includes(permission))
  })
}

// ---------------------------------------------------------------- state

let stateTimer = null
function scheduleState() {
  if (stateTimer) return
  stateTimer = setTimeout(() => { stateTimer = null; pushState() }, 120)
}

function tabSummary(t) {
  return {
    id: t.id,
    title: t.title || 'تاب جديد',
    url: t.url || '',
    favicon: t.favicon || '',
    incognito: !!t.incognito,
    blocked: t.blocked || 0,
    loading: !!t.loading,
    media: t.mediaCount || 0,
    error: t.error || ''
  }
}

function pushState() {
  if (!chromeView || chromeView.webContents.isDestroyed()) return
  const active = tabs.get(activeId)
  chromeView.webContents.send('state', {
    tabs: [...tabs.values()].map(tabSummary),
    activeId,
    panel,
    settings: store.settings,
    canBack: active ? active.wc.navigationHistory.canGoBack() : false,
    canForward: active ? active.wc.navigationHistory.canGoForward() : false,
    loading: active ? !!active.loading : false,
    find: Object.assign({ visible: findVisible }, findState),
    bookmarked: active ? store.isBookmarked(active.url) : false,
    downloads: downloads.list(),
    media: mediaState,
    platform: process.platform,
    versions: {
      app: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome
    },
    adblock: blocker ? blocker.stats : { filters: 0, hosts: 0 },
    safety: safety ? { hosts: safety.count } : { hosts: 0 }
  })
}

function sendEvent(name, data) {
  if (chromeView && !chromeView.webContents.isDestroyed()) chromeView.webContents.send('event', name, data)
}

function toast(message) { sendEvent('toast', message) }

// ---------------------------------------------------------------- layout

function layout() {
  if (!win || !chromeView) return
  const [w, h] = win.getContentSize()
  chromeView.setBounds({ x: 0, y: 0, width: w, height: h })
  const active = tabs.get(activeId)
  for (const t of tabs.values()) {
    if (t === active && !panel) {
      t.view.setBounds({ x: 0, y: CHROME_H, width: w, height: Math.max(0, h - CHROME_H) })
    } else {
      t.view.setBounds({ x: 0, y: CHROME_H, width: 0, height: 0 })
    }
  }
}

function showActive() {
  const active = tabs.get(activeId)
  for (const t of tabs.values()) {
    if (t === active) {
      win.contentView.addChildView(t.view)
    } else {
      try { win.contentView.removeChildView(t.view) } catch (e) {}
    }
  }
  layout()
}

// ---------------------------------------------------------------- tabs

function createTab({ url, incognito = false, background = false } = {}) {
  const id = nextTabId++
  const sess = getSession(incognito)
  prepareSession(sess, incognito ? 'incognito' : 'normal')
  const view = new WebContentsView({
    webPreferences: {
      session: sess,
      preload: path.join(__dirname, 'preload-tab.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: false,
      spellcheck: true
    }
  })
  const wc = view.webContents
  const tab = {
    id, view, wc, incognito, blocked: 0, title: 'تاب جديد', url: '', favicon: '',
    loading: false, mediaCount: 0, error: ''
  }
  tabs.set(id, tab)

  wc.setWindowOpenHandler(({ url: target, disposition }) => {
    if (target && isHttp(target)) {
      createTab({ url: target, incognito })
      return { action: 'deny' }
    }
    if (target && /^(mailto|tel):/i.test(target)) {
      shell.openExternal(target)
    }
    return { action: 'deny' }
  })

  wc.on('page-title-updated', (e, title) => {
    tab.title = title
    if (id === activeId && win) win.setTitle(title + ' — EGY Browser')
    scheduleState()
  })
  wc.on('page-favicon-updated', (e, icons) => { tab.favicon = icons && icons[0] ? icons[0] : ''; scheduleState() })
  wc.on('did-start-loading', () => { tab.loading = true; scheduleState() })
  wc.on('did-stop-loading', () => {
    tab.loading = false
    tab.blocked = tab.blocked // keep counter
    scheduleState()
  })
  wc.on('did-start-navigation', (e, target, isInPlace, isMainFrame) => {
    if (isMainFrame && isHttp(target)) {
      tab.url = target
      tab.error = ''
      scheduleState()
    }
  })
  wc.on('did-navigate', (e, target) => {
    tab.url = target
    if (!incognito && isHttp(target)) {
      store.addHistory({ id: 'h' + Date.now() + Math.random().toString(36).slice(2, 7), url: target, title: tab.title, ts: Date.now() })
    }
    applyUserscripts(tab, target)
    scheduleState()
  })
  wc.on('did-navigate-in-page', (e, target, isMainFrame) => {
    if (isMainFrame) { tab.url = target; scheduleState() }
  })
  wc.on('did-fail-load', (e, code, desc, validatedURL, isMainFrame) => {
    if (!isMainFrame) return
    if (code === -3) return
    tab.error = `${desc} (${code})`
    tab.loading = false
    scheduleState()
  })
  wc.on('render-process-gone', (e, details) => {
    crashLog(`render-process-gone tab=${tab.id} reason=${details.reason} exit=${details.exitCode}`)
    tab.error = 'الصفحة وقعت — دوس تحديث'
    scheduleState()
  })
  wc.on('found-in-page', (e, result) => {
    findState.matches = result.matches || 0
    findState.current = result.activeMatchOrdinal || 0
    scheduleState()
  })
  wc.on('dom-ready', () => {
    if (store.settings.adblock && siteAllowed(hostOf(tab.url))) {
      // shield off for this site: nothing to inject
    }
    scheduleState()
  })
  wc.on('context-menu', (e, params) => buildContextMenu(tab, params))
  wc.on('before-input-event', (e, input) => {
    // let the chrome UI own browser shortcuts
    if (input.control && !input.alt && !input.meta) {
      const k = (input.key || '').toLowerCase()
      const map = { t: 'tab:new', w: 'tab:close', l: 'focus:address', f: 'find:open', j: 'panel:downloads', h: 'panel:history', d: 'bookmark:toggle' }
      if (map[k]) {
        if (input.shift && k === 'n') return
        e.preventDefault()
        handleShortcut(map[k])
      }
      if (input.shift && k === 'n') { e.preventDefault(); handleShortcut('tab:new-incognito') }
      if (k === 'r') { e.preventDefault(); tab.wc.reload() }
    }
  })

  wc.loadURL(url || store.settings.homeUrl).catch(() => {})

  if (!background) selectTab(id)
  scheduleState()
  return tab
}

function applyUserscripts(tab, url) {
  const scripts = store.settings.userscripts || []
  if (!scripts.length) return
  const host = hostOf(url)
  for (const s of scripts) {
    if (!s.code) continue
    if (s.match && s.match !== '*' && !host.includes(s.match)) continue
    tab.wc.executeJavaScript(s.code, true).catch(() => {})
  }
}

function buildContextMenu(tab, params) {
  const items = []
  if (params.linkURL) {
    items.push({ label: 'افتح الرابط في تاب جديد', click: () => createTab({ url: params.linkURL, incognito: tab.incognito }) })
    items.push({ label: 'حمّل الرابط ده', click: () => downloads.add({ url: params.linkURL, session: tab.wc.session }) })
    items.push({ label: 'انسخ الرابط', click: () => clipboard.writeText(params.linkURL) })
    items.push({ type: 'separator' })
  }
  if (params.mediaType === 'image' && params.srcURL) {
    items.push({ label: 'حمّل الصورة', click: () => downloads.add({ url: params.srcURL, session: tab.wc.session, suggestedName: 'image' }) })
    items.push({ label: 'انسخ رابط الصورة', click: () => clipboard.writeText(params.srcURL) })
    items.push({ type: 'separator' })
  }
  if (params.selectionText) {
    items.push({ label: 'ابحث عن النص المحدد', click: () => createTab({ url: SEARCH[store.settings.searchEngine] + encodeURIComponent(params.selectionText) }) })
    items.push({ label: 'انسخ', click: () => clipboard.writeText(params.selectionText) })
    items.push({ type: 'separator' })
  }
  if (params.isEditable) {
    items.push({ role: 'cut', label: 'قص' }, { role: 'copy', label: 'نسخ' }, { role: 'paste', label: 'لصق' })
    items.push({ type: 'separator' })
  }
  items.push({ label: 'رجوع', enabled: tab.wc.navigationHistory.canGoBack(), click: () => tab.wc.navigationHistory.goBack() })
  items.push({ label: 'تحديث', click: () => tab.wc.reload() })
  items.push({ label: 'تحميل وسائط الصفحة', click: () => openMediaPanel(tab) })
  items.push({ label: 'افتح الرابط بـ Goby Get', click: () => openInGobyGet(params.linkURL || tab.url) })
  items.push({ type: 'separator' })
  items.push({ label: 'عرض مصدر الصفحة', click: () => createTab({ url: 'view-source:' + tab.url }) })
  Menu.buildFromTemplate(items).popup({ window: win })
}

function selectTab(id) {
  if (!tabs.has(id)) return
  activeId = id
  const t = tabs.get(id)
  if (win && t) win.setTitle((t.title || 'EGY Browser') + ' — EGY Browser')
  if (panel) { panel = null }
  showActive()
  scheduleState()
}

function closeTab(id) {
  const t = tabs.get(id)
  if (!t) return
  tabs.delete(id)
  try { win.contentView.removeChildView(t.view) } catch (e) {}
  try { t.wc.close() } catch (e) {}
  if (activeId === id) {
    const next = [...tabs.keys()].pop()
    activeId = next || null
    if (!next) createTab({ url: store.settings.homeUrl })
    else selectTab(next)
  }
  if (!tabs.size) createTab({ url: store.settings.homeUrl })
  scheduleState()
}

function activeTab() { return tabs.get(activeId) }

function navigate(input) {
  const tab = activeTab()
  if (!tab) return
  const target = normalizeInput(input, store.settings)
  tab.wc.loadURL(target).catch(() => {})
}

// ---------------------------------------------------------------- media / yt-dlp

function gobyGetExe() {
  const roots = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : '',
    process.env.PROGRAMFILES || '',
    process.env['PROGRAMFILES(X86)'] || ''
  ].filter(Boolean)
  for (const root of roots) {
    let entries = []
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch (e) { continue }
    for (const ent of entries) {
      if (!ent.isDirectory() || !/goby/i.test(ent.name)) continue
      const dir = path.join(root, ent.name)
      let files = []
      try { files = fs.readdirSync(dir) } catch (e) { continue }
      const exe = files.find((f) => /^goby.*\.exe$/i.test(f) && !/uninstall|setup|portable|crash/i.test(f))
      if (exe) return path.join(dir, exe)
    }
  }
  return ''
}

function openInGobyGet(url) {
  if (!url) return false
  const exe = gobyGetExe()
  if (!exe) { toast('Goby Get مش متثبت على الجهاز — نزّله من صفحة الإصدارات'); return false }
  try {
    spawn(exe, [url], { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch (e) {
    toast('Goby Get مافتحش')
    return false
  }
}

function ytdlpBin() {
  const candidates = [
    path.join(process.resourcesPath || '', 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'),
    path.join(__dirname, 'resources', 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
  ]
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c } catch (e) {}
  }
  return ''
}

async function openMediaPanel(tab) {
  const target = tab && tab.url ? tab.url : (activeTab() ? activeTab().url : '')
  if (!isHttp(target)) { toast('افتح صفحة فيها فيديو الأول'); return }
  mediaState = { tabId: tab ? tab.id : activeId, url: target, loading: true, error: '', data: null }
  panel = 'media'
  pushState()
  try {
    const data = await ytdlp.listFormats(target)
    mediaState = { tabId: mediaState.tabId, url: target, loading: false, error: '', data }
  } catch (e) {
    mediaState = { tabId: mediaState.tabId, url: target, loading: false, error: e.message, data: null }
  }
  pushState()
}

function startMediaDownload({ url, formatId, title, force }) {
  // duplicate prevention: the same media URL was downloaded before
  const prev = store.data.downloadLog.find((d) => d.url === url)
  if (prev && !force) {
    sendEvent('media-duplicate', { url, name: prev.name, ts: prev.ts, formatId })
    return { duplicate: true, name: prev.name }
  }
  const label = `${title || 'فيديو'}${formatId ? ' [' + formatId + ']' : ''}`
  const rowId = downloads.addExternal({ url, name: label, kind: 'media' })
  const jobId = ytdlp.download({
    url,
    formatId,
    title,
    onProgress: (p) => {
      downloads.updateExternal(rowId, {
        percent: p.percent,
        speedLabel: p.speed,
        etaLabel: p.eta,
        sizeLabel: p.sizeLabel
      })
    },
    onDone: (r) => {
      const name = r.path ? path.basename(r.path) : label
      downloads.updateExternal(rowId, { state: 'done', percent: 100, name, path: r.path || '', speedLabel: '', etaLabel: '' })
      toast('خلص التحميل: ' + name)
      if (r.path) store.logDownload({ url, name, path: r.path, ts: Date.now() })
      sendEvent('media-done', { id: jobId, path: r.path })
    },
    onError: (err) => {
      downloads.updateExternal(rowId, { state: 'error', error: err.error, speedLabel: '', etaLabel: '' })
      toast('التحميل فشل: ' + err.error)
      sendEvent('media-error', { id: jobId, error: err.error })
    }
  })
  mediaJobMap.set(rowId, jobId)
  sendEvent('media-started', { id: jobId, title })
  return { jobId, rowId }
}

// ---------------------------------------------------------------- settings apply

function applySettings() {
  const s = store.settings
  for (const sess of [getSession(false), getSession(true)]) {
    try { sess.setUserAgent(s.desktopMode ? DESKTOP_UA : '') } catch (e) {}
  }
  for (const t of tabs.values()) {
    try { t.wc.setUserAgent(s.desktopMode ? DESKTOP_UA : '') } catch (e) {}
  }
  if (s.theme === 'system') nativeTheme.themeSource = 'system'
  else nativeTheme.themeSource = s.theme === 'light' ? 'light' : 'dark'
  scheduleState()
}

// ---------------------------------------------------------------- IPC

function handleShortcut(action) {
  const tab = activeTab()
  switch (action) {
    case 'tab:new': createTab({ url: store.settings.homeUrl }); break
    case 'tab:new-incognito': createTab({ url: store.settings.homeUrl, incognito: true }); break
    case 'tab:close': if (activeId) closeTab(activeId); break
    case 'focus:address': sendEvent('focus-address'); break
    case 'find:open':
      findVisible = !findVisible
      if (!findVisible) {
        const t = activeTab()
        if (t) t.wc.stopFindInPage('clearSelection')
        findState = { active: false, text: '', matches: 0, current: 0 }
      }
      panel = null
      pushState()
      break
    case 'panel:downloads': panel = 'downloads'; pushState(); break
    case 'panel:history': panel = 'history'; pushState(); break
    case 'bookmark:toggle':
      if (tab && tab.url) {
        const on = store.toggleBookmark({ id: 'b' + Date.now(), url: tab.url, title: tab.title, ts: Date.now() })
        toast(on ? 'اتضافت للمفضلة' : 'اتشالت من المفضلة')
        pushState()
      }
      break
  }
}

function registerIpc() {
  ipcMain.handle('state:get', () => {
    pushState()
    return { ok: true }
  })
  ipcMain.handle('tab:new', (e, opts) => { createTab(opts || {}); return true })
  ipcMain.handle('tab:close', (e, id) => { closeTab(id); return true })
  ipcMain.handle('tab:select', (e, id) => { selectTab(id); return true })
  ipcMain.handle('nav:go', (e, input) => { navigate(input); return true })
  ipcMain.handle('nav:action', (e, action) => {
    const tab = activeTab()
    if (!tab) return false
    const h = tab.wc.navigationHistory
    if (action === 'back' && h.canGoBack()) h.goBack()
    else if (action === 'forward' && h.canGoForward()) h.goForward()
    else if (action === 'reload') tab.wc.reload()
    else if (action === 'stop') tab.wc.stop()
    else if (action === 'home') tab.wc.loadURL(store.settings.homeUrl)
    return true
  })
  ipcMain.handle('panel:open', (e, name) => {
    if (name === 'find') {
      findVisible = true
      panel = null
    } else {
      panel = name || null
      if (panel) findVisible = false
    }
    pushState()
    return true
  })
  ipcMain.handle('panel:close', () => { panel = null; pushState(); return true })
  ipcMain.handle('settings:set', (e, { key, value }) => {
    store.setSetting(key, value)
    applySettings()
    return true
  })
  ipcMain.handle('settings:pick-folder', async () => {
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'اختار مجلد الحفظ' })
    if (!res.canceled && res.filePaths[0]) {
      store.setSetting('downloadDir', res.filePaths[0])
      pushState()
      return res.filePaths[0]
    }
    return store.settings.downloadDir
  })
  ipcMain.handle('settings:clear', async (e, opts) => {
    const parts = []
    if (opts.history) { store.clearHistory(); parts.push('التاريخ') }
    if (opts.bookmarks) { store.clearBookmarks(); parts.push('المفضلة') }
    if (opts.cookies) {
      for (const sess of [getSession(false)]) {
        try { await sess.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] }) } catch (err) {}
      }
      parts.push('الكوكيز')
    }
    if (opts.cache) {
      for (const sess of [getSession(false), getSession(true)]) {
        try { await sess.clearCache() } catch (err) {}
      }
      parts.push('الكاش')
    }
    pushState()
    toast('اتمسحت: ' + (parts.join('، ') || 'حاجة'))
    return true
  })
  ipcMain.handle('downloads:list', () => downloads.list())
  ipcMain.handle('downloads:action', (e, { id, action }) => {
    if (mediaJobMap.has(id) && (action === 'cancel' || action === 'remove')) {
      ytdlp.cancel(mediaJobMap.get(id))
      mediaJobMap.delete(id)
    }
    if (action === 'pause') downloads.pause(id)
    else if (action === 'resume') downloads.resume(id)
    else if (action === 'cancel') downloads.cancel(id)
    else if (action === 'remove') downloads.remove(id)
    else if (action === 'open') downloads.open(id)
    else if (action === 'reveal') downloads.reveal(id)
    return true
  })
  ipcMain.handle('downloads:folder', () => { shell.openPath(store.settings.downloadDir); return true })
  ipcMain.handle('media:probe', async (e, url) => { await openMediaPanel(null); return true })
  ipcMain.handle('media:download', (e, opts) => startMediaDownload(opts))
  ipcMain.handle('media:close', () => { panel = null; pushState(); return true })
  ipcMain.handle('history:list', () => store.data.history.slice(-500).reverse())
  ipcMain.handle('history:clear', () => { store.clearHistory(); pushState(); return true })
  ipcMain.handle('history:delete', (e, id) => { store.deleteHistory(id); pushState(); return true })
  ipcMain.handle('bookmarks:list', () => store.data.bookmarks)
  ipcMain.handle('bookmarks:toggle', () => { handleShortcut('bookmark:toggle'); return store.isBookmarked(activeTab() ? activeTab().url : '') })
  ipcMain.handle('find:start', (e, text) => {
    const tab = activeTab()
    if (!tab) return false
    findVisible = true
    findState = { active: true, text, matches: findState.matches, current: findState.current }
    if (text) tab.wc.findInPage(text, { findNext: false })
    pushState()
    return true
  })
  ipcMain.handle('find:next', (e, dir) => {
    const tab = activeTab()
    if (!tab || !findState.text) return false
    tab.wc.findInPage(findState.text, { forward: dir !== 'prev', findNext: true })
    return true
  })
  ipcMain.handle('find:stop', () => {
    const tab = activeTab()
    if (tab) tab.wc.stopFindInPage('clearSelection')
    findState = { active: false, text: '', matches: 0, current: 0 }
    findVisible = false
    pushState()
    return true
  })
  ipcMain.handle('reader:toggle', () => {
    const tab = activeTab()
    if (tab) tab.wc.send('reader:toggle')
    return true
  })
  ipcMain.handle('userscripts:list', () => store.settings.userscripts || [])
  ipcMain.handle('userscripts:save', (e, script) => {
    const list = store.settings.userscripts || []
    const i = list.findIndex((s) => s.id === script.id)
    if (i >= 0) list[i] = script
    else list.push(Object.assign({ id: 'u' + Date.now() }, script))
    store.setSetting('userscripts', list)
    pushState()
    return true
  })
  ipcMain.handle('userscripts:delete', (e, id) => {
    store.setSetting('userscripts', (store.settings.userscripts || []).filter((s) => s.id !== id))
    pushState()
    return true
  })
  ipcMain.handle('shield:toggle-site', () => {
    const tab = activeTab()
    if (!tab) return false
    const host = registrableHost(hostOf(tab.url))
    if (!host) return false
    const list = store.settings.allowedSites || []
    const i = list.indexOf(host)
    if (i >= 0) list.splice(i, 1)
    else list.push(host)
    store.setSetting('allowedSites', list)
    tab.wc.reload()
    toast(i >= 0 ? `الحجب رجع شغال على ${host}` : `الحجب موقوف على ${host}`)
    return i < 0
  })
  ipcMain.handle('goby:get', (e, url) => { return openInGobyGet(url) })
  ipcMain.handle('safety:continue', (e, url) => {
    bypassOnce.add(url)
    const tab = activeTab()
    if (tab) tab.wc.loadURL(url)
    return true
  })
  ipcMain.handle('clipboard:write', (e, text) => { clipboard.writeText(String(text || '')); return true })
  ipcMain.handle('open:external', (e, url) => { shell.openExternal(url); return true })
  ipcMain.handle('diag:run', async () => {
    const v = await ytdlp.version()
    return {
      ytdlp: { path: ytdlpBin(), version: v, exists: !!ytdlpBin() },
      adblock: blocker.stats,
      safety: { hosts: safety.count },
      downloadDir: store.settings.downloadDir,
      platform: process.platform,
      arch: process.arch,
      versions: { app: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
      tabs: tabs.size,
      sessions: [...preparedSessions],
      crashLog: readCrashLog().split('\n').slice(-20).join('\n')
    }
  })
  ipcMain.handle('crashlog:read', () => readCrashLog())
  ipcMain.handle('crashlog:clear', () => {
    try { fs.writeFileSync(userDataFile('crash.log'), '') } catch (e) {}
    return true
  })
  ipcMain.handle('app:version', () => app.getVersion())

  // messages from page preload
  ipcMain.on('page:media-state', (e, data) => {
    const tab = tabForWebContentsId(e.sender.id)
    if (!tab) return
    tab.mediaCount = data && data.count ? data.count : 0
    scheduleState()
  })
  ipcMain.on('page:download-media', (e) => {
    const tab = tabForWebContentsId(e.sender.id)
    if (tab) openMediaPanel(tab)
  })
  ipcMain.on('page:toast', (e, msg) => toast(String(msg || '')))
}

// ---------------------------------------------------------------- window

function createWindow() {
  win = new BaseWindow({
    width: 1280,
    height: 860,
    minWidth: 880,
    minHeight: 560,
    title: 'EGY Browser',
    backgroundColor: store.settings.theme === 'light' ? '#eef1f5' : '#0d1117',
    show: false
  })
  win.setTitle('EGY Browser')
  chromeView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload-chrome.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  win.contentView.addChildView(chromeView)
  chromeView.webContents.loadFile(path.join(__dirname, 'chrome', 'index.html'))
  chromeView.webContents.on('did-finish-load', () => pushState())
  chromeView.webContents.on('render-process-gone', (e, d) => crashLog('chrome-ui-gone ' + d.reason))
  win.on('resize', () => layout())
  win.on('closed', () => { win = null })
  win.once('ready-to-show', () => win.show())
  setTimeout(() => { if (win) win.show() }, 800)
  layout()
  createTab({ url: store.settings.homeUrl })
  setTimeout(layout, 300)
}

// ---------------------------------------------------------------- self test

async function runSelfTest() {
  const report = { steps: [], ok: false, startedAt: new Date().toISOString() }
  const step = (name, ok, detail) => { report.steps.push({ name, ok, detail }); console.log(`[selftest] ${ok ? 'PASS' : 'FAIL'} ${name} ${detail ? '- ' + detail : ''}`) }
  const outDir = process.env.EGY_SELFTEST_DIR || path.join(os.tmpdir(), 'egy-selftest')
  fs.mkdirSync(outDir, { recursive: true })
  const shot = async (view, name) => {
    try {
      const img = await Promise.race([
        view.webContents.capturePage(),
        new Promise((r) => setTimeout(() => r(null), 8000))
      ])
      if (!img) return 0
      const buf = img.toPNG()
      fs.writeFileSync(path.join(outDir, name + '.png'), buf)
      return buf.length
    } catch (e) { return 0 }
  }
  // hard watchdog: the self test can never hang a CI job
  const watchdog = setTimeout(() => {
    try { report.error = 'selftest watchdog fired'; fs.writeFileSync(path.join(outDir, 'selftest-report.json'), JSON.stringify(report, null, 2)) } catch (e) {}
    app.exit(3)
  }, 8 * 60 * 1000)
  const finish = (code) => { clearTimeout(watchdog); app.exit(code) }
  try {
    await new Promise((r) => setTimeout(r, 2500))
    step('window opened', !!win && win.getContentSize()[0] > 400, 'size=' + win.getContentSize().join('x'))
    step('adblock engine loaded', !!(blocker && blocker.stats.filters > 1000), 'filters=' + (blocker ? blocker.stats.filters : 0) + ' hosts=' + (blocker ? blocker.stats.hosts : 0))
    step('startup timings', timings.window < 15000, `window ${timings.window}ms · adblock ${timings.adblock}ms (${blocker && blocker.fromCache ? 'cache' : 'parse'}) · safety ${timings.safety}ms`)
    step('safety list loaded', !!(safety && safety.count > 100), 'hosts=' + (safety ? safety.count : 0))

    // local test server
    const http = require('http')
    const payload = Buffer.alloc(2 * 1024 * 1024, 7)
    const server = http.createServer((req, res) => {
      if (req.url === '/file.bin') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length })
        return res.end(payload)
      }
      if (res.url === '/setcookie') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'egytest=1; Path=/; Max-Age=3600' })
        return res.end('<html><head><title>cookie</title></head><body>cookie set</body></html>')
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>EGY test page</title></head><body>
        <h1>صفحة اختبار</h1>
        <img src="https://securepubads.g.doubleclick.net/tag/js/gpt.js" width="1" height="1">
        <script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script>
        <p>hello</p><a href="/file.bin">download</a>
        <video width="320" controls src="/clip.mp4"></video>
        </body></html>`)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    const base = `http://127.0.0.1:${port}/`

    const tab = createTab({ url: base })
    await new Promise((r) => setTimeout(r, 3500))
    step('page loaded', tab.url.startsWith('http://127.0.0.1'), tab.url)
    step('page title read', /EGY test page|صفحة/.test(tab.title), tab.title)
    step('ad requests blocked', tab.blocked > 0, 'blocked=' + tab.blocked)
    await new Promise((r) => setTimeout(r, 600))
    const shots1 = await shot(chromeView, '01-browser')
    const shots2 = await shot(tab.view, '02-page')
    step('screenshots captured', shots1 > 5000 && shots2 > 3000, `chrome=${shots1} tab=${shots2}`)

    // history + bookmarks
    step('history recorded', store.data.history.some((h) => h.url.startsWith('http://127.0.0.1')), 'entries=' + store.data.history.length)
    store.toggleBookmark({ id: 'b-test', url: tab.url, title: tab.title, ts: Date.now() })
    step('bookmark saved', store.isBookmarked(tab.url))

    // downloads: real file over HTTP
    const dlId = downloads.add({ url: base + 'file.bin', session: tab.wc.session, suggestedName: 'file.bin' })
    const dlOk = await new Promise((resolve) => {
      const t0 = Date.now()
      const timer = setInterval(() => {
        const it = downloads.items.get(dlId)
        if (!it) { clearInterval(timer); resolve(false) }
        else if (it.state === 'done') { clearInterval(timer); resolve(fs.existsSync(it.path) && fs.statSync(it.path).size === payload.length) }
        else if (it.state === 'error') { clearInterval(timer); resolve(false) }
        else if (Date.now() - t0 > 30000) { clearInterval(timer); resolve(false) }
      }, 300)
    })
    step('file download completed with exact size', dlOk, 'id=' + dlId)

    // yt-dlp engine
    const ver = await ytdlp.version()
    step('yt-dlp binary present', !!ver, 'version=' + (ver || 'missing') + ' path=' + ytdlpBin())
    let formats = null
    const FAST = process.env.EGY_FAST === '1'
    // 1) direct media URL through the engine (works even where YouTube blocks)
    try {
      const direct = await ytdlp.listFormats('https://download.samplelib.com/mp4/sample-5s.mp4', { timeout: 40000 })
      const dOk = await new Promise((resolve) => {
        ytdlp.download({
          url: 'https://download.samplelib.com/mp4/sample-5s.mp4',
          formatId: direct.formats[0] ? direct.formats[0].id : 'best',
          title: 'direct-test',
          onProgress: () => {},
          onDone: (r) => resolve(!!r.path && fs.existsSync(r.path) && fs.statSync(r.path).size > 50000),
          onError: () => resolve(false)
        })
        setTimeout(() => resolve(false), 45000)
      })
      step('engine download from a direct media URL', dOk, 'formats=' + (direct.formats ? direct.formats.length : 0))
      const testUrl = 'https://download.samplelib.com/mp4/sample-5s.mp4?t=' + Date.now()
      const res = startMediaDownload({ url: testUrl, formatId: 'best', title: 'manager-test' })
      await new Promise((r) => setTimeout(r, 1500))
      const row = downloads.items.get(res.rowId)
      step('media downloads show up in the downloads manager', !!row && row.kind === 'media', 'row=' + (row ? row.state : 'missing'))
      if (res.jobId) ytdlp.cancel(res.jobId)
      store.logDownload({ url: testUrl, name: 'sample-5s.mp4', path: '/tmp/sample-5s.mp4', ts: Date.now() })
      const dupRes = startMediaDownload({ url: testUrl, formatId: 'best', title: 'manager-test' })
      step('duplicate media download is caught', !!(dupRes && dupRes.duplicate), JSON.stringify(dupRes))
    } catch (e) {
      step('engine download from a direct media URL', false, 'error=' + e.message)
    }
    if (!FAST) {
      try {
        formats = await ytdlp.listFormats('https://www.youtube.com/watch?v=BaW_jenozKc', { timeout: 45000 })
        step('youtube format extraction', !!(formats && formats.formats.length), 'title=' + (formats ? formats.title : '') + ' formats=' + (formats ? formats.formats.length : 0))
      } catch (e) {
        step('youtube format extraction', false, 'error=' + e.message)
      }
      if (formats && formats.formats.length) {
        const pick = formats.formats.find((f) => f.kind === 'both' && f.height && f.height <= 480) || formats.formats[0]
        const ok = await new Promise((resolve) => {
          ytdlp.download({
            url: formats.url,
            formatId: pick.id,
            title: formats.title,
            onProgress: () => {},
            onDone: (r) => resolve(!!r.path && fs.existsSync(r.path) && fs.statSync(r.path).size > 10000),
            onError: () => resolve(false)
          })
          setTimeout(() => resolve(false), 60000)
        })
        step('youtube media download', ok, 'format=' + pick.id)
      }
    }

    // a real site, to prove normal browsing works end to end
    try {
      const real = createTab({ url: 'https://example.com/' })
      await new Promise((r) => setTimeout(r, 4000))
      step('real site loads', /example/i.test(real.title || '') || /example\.com/.test(real.url), 'title=' + real.title)
      await shot(real.view, '05-real-site')
      closeTab(real.id)
      selectTab(tab.id)
    } catch (e) { step('real site loads', false, e.message) }

    // HTTPS-only upgrade
    try {
      const htab = createTab({ url: 'http://example.com/' })
      await new Promise((r) => setTimeout(r, 4500))
      step('HTTPS-only upgrade', (htab.url || '').startsWith('https://'), htab.url)
      closeTab(htab.id)
      selectTab(tab.id)
    } catch (e) { step('HTTPS-only upgrade', false, e.message) }

    // malicious site protection
    try {
      const badHost = safety && safety.bad && safety.bad.size ? [...safety.bad][0] : ''
      if (!badHost) throw new Error('no bad hosts loaded')
      const btab = createTab({ url: 'http://' + badHost + '/' })
      await new Promise((r) => setTimeout(r, 3500))
      const blocked = /blocked\.html/.test(btab.url || '') || !!btab.blockedBySafety
      step('malicious site shows the warning page', blocked, 'host=' + badHost + ' url=' + (btab.url || '').slice(0, 60))
      await shot(btab.view, '06-blocked')
      closeTab(btab.id)
      selectTab(tab.id)
    } catch (e) { step('malicious site shows the warning page', false, e.message) }

    // incognito keeps nothing
    try {
      const ntab = createTab({ url: base + 'setcookie' })
      await new Promise((r) => setTimeout(r, 2500))
      const normalCookies = await getSession(false).cookies.get({})
      const incogCookies = await getSession(true).cookies.get({})
      step('incognito session is isolated (starts with none of the normal session cookies)', normalCookies.length > 0 && incogCookies.length === 0, `normal=${normalCookies.length} incognito=${incogCookies.length}`)
      closeTab(ntab.id)
      selectTab(tab.id)
    } catch (e) { step('incognito session is isolated (no cookies shared with the normal one)', false, e.message) }

    // panels + settings screenshots
    panel = 'settings'; pushState()
    await new Promise((r) => setTimeout(r, 900))
    step('settings panel screenshot', (await shot(chromeView, '03-settings')) > 5000)
    panel = 'downloads'; pushState()
    await new Promise((r) => setTimeout(r, 700))
    step('downloads panel screenshot', (await shot(chromeView, '04-downloads')) > 5000)
    panel = null; pushState()

    // second tab + incognito
    const t2 = createTab({ url: 'about:blank' })
    await new Promise((r) => setTimeout(r, 1200))
    step('second tab created', tabs.size >= 2, 'tabs=' + tabs.size)
    selectTab(tab.id)
    const incog = createTab({ url: 'about:blank', incognito: true })
    await new Promise((r) => setTimeout(r, 800))
    step('incognito tab created', !!incog && incog.incognito)
    closeTab(incog.id); closeTab(t2.id)
    await new Promise((r) => setTimeout(r, 500))

    // find bar must float over the page, never replace it with an empty panel
    selectTab(tab.id)
    handleShortcut('find:open')
    await new Promise((r) => setTimeout(r, 400))
    step('find bar floats over the page (no empty panel)', findVisible === true && panel === null, `visible=${findVisible} panel=${panel}`)
    handleShortcut('find:open')

    // find in page
    selectTab(tab.id)
    await new Promise((r) => setTimeout(r, 500))
    tab.wc.findInPage('hello')
    await new Promise((r) => setTimeout(r, 800))
    step('find in page', findState.matches > 0, 'matches=' + findState.matches)

    server.close()
    report.ok = report.steps.every((s) => s.ok || /youtube/.test(s.name))
    report.finishedAt = new Date().toISOString()
  } catch (e) {
    report.error = e && e.stack ? e.stack : String(e)
    crashLog('selftest error ' + report.error)
  }
  fs.writeFileSync(path.join(outDir, 'selftest-report.json'), JSON.stringify(report, null, 2))
  console.log('SELFTEST_REPORT ' + path.join(outDir, 'selftest-report.json'))
  if (SELFTEST) setTimeout(() => finish(report.ok ? 0 : 2), 800)
}

// ---------------------------------------------------------------- lifecycle

process.on('uncaughtException', (err) => crashLog('uncaught ' + (err && err.stack ? err.stack : err)))
process.on('unhandledRejection', (err) => crashLog('unhandled ' + (err && err.stack ? err.stack : err)))

app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling')
if (process.platform === 'linux') app.commandLine.appendSwitch('no-sandbox')

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  store = new Store(app.getPath('userData'))
  if (!store.settings.downloadDir) store.setSetting('downloadDir', app.getPath('downloads'))
  blocker = new AdBlocker({ assetsDir: path.join(__dirname, 'assets'), cacheDir: app.getPath('userData') })
  safety = new Safety({ assetsDir: path.join(__dirname, 'assets') })
  downloads = new Downloads({
    store,
    getSettings: () => store.settings,
    onChange: (list) => sendEvent('downloads', list),
    promptSave: async (suggested) => {
      const res = await dialog.showSaveDialog(win, {
        title: 'تحميل الملف',
        defaultPath: path.join(store.settings.downloadDir, suggested || 'download')
      })
      return res.canceled ? '' : res.filePath
    }
  })
  ytdlp = new YtDlp({ binPath: ytdlpBin(), getDownloadDir: () => store.settings.downloadDir })
  let t = Date.now()
  try { await blocker.init() } catch (e) { crashLog('adblock init ' + e.message) }
  timings.adblock = Date.now() - t
  t = Date.now()
  try { await safety.init() } catch (e) { crashLog('safety init ' + e.message) }
  timings.safety = Date.now() - t
  applySettings()
  registerIpc()
  createWindow()
  timings.window = Date.now() - BOOT_T0
  if (SELFTEST) runSelfTest()
})

app.on('window-all-closed', () => { app.quit() })
app.on('before-quit', () => { try { store.saveNow() } catch (e) {} })
