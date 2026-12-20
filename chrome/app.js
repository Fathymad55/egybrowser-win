'use strict'
/* EGY Browser — chrome UI renderer */
const api = window.egy
const $ = (sel) => document.querySelector(sel)
const el = (id) => document.getElementById(id)

let state = null
let prevPanel = null
let menuOpen = false
let panelData = { history: null, bookmarks: null, diag: null, crash: '', usForm: false }
let mediaJobs = {}

const SEARCH_NAMES = { google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo', yahoo: 'Yahoo' }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

api.onState((s) => { state = s; render() })
api.onEvent((name, data) => {
  if (name === 'toast') toast(data)
  else if (name === 'focus-address') { el('address').focus(); el('address').select() }
  else if (name === 'downloads') { if (state) { state.downloads = data; renderDownloads() ; renderBadges() } }
  else if (name === 'media-progress') {
    mediaJobs[data.id] = data
    const node = document.getElementById('job-' + data.id)
    if (node) {
      node.querySelector('.bar i').style.width = (data.percent || 0) + '%'
      node.querySelector('.meta').textContent = `${data.percent || 0}% · ${data.speed || ''} ${data.eta ? '· باقي ' + data.eta : ''}`
    }
  } else if (name === 'media-started') {
    toast('بدأ التحميل: ' + (data.title || ''))
  } else if (name === 'media-done') {
    toast('خلص التحميل')
  } else if (name === 'media-error') {
    toast('التحميل فشل: ' + data.error)
  } else if (name === 'media-duplicate') {
    panelData.dup = data
    renderPanel()
  }
})

function toast(msg) {
  const t = document.createElement('div')
  t.className = 'toast'
  t.textContent = msg
  el('toasts').appendChild(t)
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 300) }, 3200)
}

function render() {
  if (!state) return
  const theme = state.settings.theme === 'system'
    ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    : state.settings.theme
  document.documentElement.dataset.theme = theme
  renderTabs()
  renderToolbar()
  renderBadges()
  if (state.panel !== prevPanel) {
    prevPanel = state.panel
    onPanelChange()
  }
  renderPanel()
  renderFind()
  if (el('desktopState')) el('desktopState').textContent = state.settings.desktopMode ? 'مفعّل' : 'مقفول'
}

function renderTabs() {
  const wrap = el('tabs')
  wrap.innerHTML = ''
  for (const t of state.tabs) {
    const d = document.createElement('div')
    d.className = 'tab' + (t.id === state.activeId ? ' active' : '') + (t.incognito ? ' incognito' : '')
    d.title = t.url
    const fav = t.favicon
      ? `<img class="fav" src="${esc(t.favicon)}" onerror="this.style.display='none'">`
      : (t.incognito ? '<span class="dot" style="background:#a78bfa"></span>' : '<span class="dot"></span>')
    d.innerHTML = `${fav}<span class="t">${esc(t.title || 'تاب جديد')}</span><span class="x" data-a="tab:close" data-v="${t.id}">✕</span>`
    d.addEventListener('click', (e) => {
      if (e.target.closest('[data-a="tab:close"]')) return
      api.invoke('tab:select', t.id)
    })
    wrap.appendChild(d)
  }
}

function renderToolbar() {
  document.querySelectorAll('[data-act]').forEach((b) => {
    const a = b.dataset.act
    if (a === 'back') b.disabled = !state.canBack
    if (a === 'forward') b.disabled = !state.canForward
  })
  const rb = el('reloadBtn')
  if (rb) {
    rb.dataset.act = state.loading ? 'stop' : 'reload'
    rb.innerHTML = state.loading
      ? '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v4h-4"/></svg>'
    rb.title = state.loading ? 'وقف' : 'تحديث'
  }
  const addr = el('address')
  const active = state.tabs.find((t) => t.id === state.activeId)
  if (document.activeElement !== addr && active) {
    addr.value = active.url && active.url !== 'about:blank' ? active.url : ''
  }
  el('star').classList.toggle('on', !!state.bookmarked)
  const shield = el('shield')
  shield.classList.toggle('off', !state.settings.adblock)
  el('blocked').textContent = active ? active.blocked : 0
  el('lock').textContent = active && active.url && active.url.startsWith('https:') ? '🔒' : (active && active.url ? '⚠️' : '')
}

function renderBadges() {
  const active = state && state.tabs.find((t) => t.id === state.activeId)
  const mb = el('mediabadge')
  if (mb) {
    mb.textContent = active ? active.media : 0
    mb.classList.toggle('zero', !active || !active.media)
  }
  const db = el('dlbadge')
  if (db) {
    const running = (state.downloads || []).filter((d) => d.state === 'downloading').length
    db.textContent = running
    db.classList.toggle('zero', !running)
  }
}

function onPanelChange() {
  if (state.panel === 'history' && !panelData.history) loadHistory()
  if (state.panel === 'bookmarks' && !panelData.bookmarks) loadBookmarks()
  if (state.panel === 'about') runDiag()
}

async function loadHistory() {
  panelData.history = await api.invoke('history:list')
  renderPanel()
}
async function loadBookmarks() {
  panelData.bookmarks = await api.invoke('bookmarks:list')
  renderPanel()
}
async function runDiag() {
  panelData.diag = null
  renderPanel()
  panelData.diag = await api.invoke('diag:run')
  panelData.crash = panelData.diag.crashLog || ''
  renderPanel()
}

function panelShell(title, body) {
  return `<div class="panelhead"><h2>${esc(title)}</h2><button class="close" data-a="panel:close">إغلاق</button></div>${body}`
}

function switchRow(label, sub, key, on) {
  return `<div class="row"><div class="label"><span>${esc(label)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</div>
    <button class="switch ${on ? 'on' : ''}" data-a="set" data-k="${key}" data-v="toggle"></button></div>`
}

function renderPanel(force) {
  const panel = el('panel')
  if (!state.panel) { panel.classList.add('hidden'); panel.innerHTML = ''; panel.dataset.kind = ''; return }
  // never rebuild the panel under the user's cursor while they are typing in it
  const active = document.activeElement
  if (!force && panel.dataset.kind === state.panel && active && panel.contains(active) &&
      /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) {
    return
  }
  panel.dataset.kind = state.panel
  panel.classList.remove('hidden')
  let html = ''
  if (state.panel === 'settings') html = settingsHtml()
  else if (state.panel === 'downloads') html = downloadsHtml()
  else if (state.panel === 'history') html = historyHtml()
  else if (state.panel === 'bookmarks') html = bookmarksHtml()
  else if (state.panel === 'media') html = mediaHtml()
  else if (state.panel === 'about') html = aboutHtml()
  panel.innerHTML = html
  const addrIn = document.getElementById('homeInput')
  if (addrIn) addrIn.value = state.settings.homeUrl
}

function settingsHtml() {
  const s = state.settings
  const allowed = s.allowedSites || []
  const scripts = s.userscripts || []
  const engineOpts = Object.entries(SEARCH_NAMES).map(([k, n]) => `<option value="${k}" ${s.searchEngine === k ? 'selected' : ''}>${n}</option>`).join('')
  return panelShell('الإعدادات', `
  <div class="card">
    <h3>المتصفح</h3>
    <div class="row"><div class="label"><span>محرك البحث</span><small>بيتغيّر فعلًا في شريط العنوان</small></div>
      <select data-a="set" data-k="searchEngine">${engineOpts}</select></div>
    <div class="row"><div class="label"><span>الصفحة الرئيسية</span></div>
      <div style="display:flex;gap:6px"><input id="homeInput" type="text" dir="ltr" style="min-width:280px">
      <button class="btn small" data-a="set-home">حفظ</button></div></div>
  </div>

  <div class="card">
    <h3>الخصوصية والأمان</h3>
    ${switchRow('HTTPS فقط', 'افتح المواقع على الاتصال الآمن بس', 'httpsOnly', s.httpsOnly)}
    ${switchRow('كوكيز الطرف التالت', 'مقفولة افتراضيًا: بتمنع تتبعك بين المواقع', 'blockThirdPartyCookies', s.blockThirdPartyCookies)}
    ${switchRow('مانع الإعلانات', `قائمة EasyList + ${(state.adblock.hosts || 0).toLocaleString('en')} مضيف إعلان ومتتبع`, 'adblock', s.adblock)}
    ${switchRow('حماية من المواقع الضارة', `قائمة ${(state.safety.hosts || 0).toLocaleString('en')} موقع مخترق أو تصيّد`, 'maliciousProtection', s.maliciousProtection)}
    ${switchRow('زر التحميل العائم', 'بيظهر فوق الصفحة لما يكون فيها فيديو ينفع يتحمّل', 'floatButton', s.floatButton)}
    <div class="row"><div class="label"><span>متصفح خفي</span><small>تاب خاص: مفيش كوكيز ولا تاريخ ولا حفظ</small></div>
      <button class="btn" data-a="tab:new-incognito">افتح تاب خفي</button></div>
    <div class="row"><div class="label"><span>مواقع مسموح لها</span><small>الحجب موقوف عليها</small></div>
      <span class="val">${allowed.length ? esc(allowed.join('، ')) : 'مفيش مواقع مسموح لها'}</span></div>
    ${allowed.length ? `<div class="row"><div></div><button class="btn small danger" data-a="allowed-clear">امسح القائمة</button></div>` : ''}
  </div>

  <div class="card">
    <h3>التحميلات</h3>
    <div class="row"><div class="label"><span>مجلد الحفظ</span><small>${esc(s.downloadDir)}</small></div>
      <div style="display:flex;gap:6px"><button class="btn small" data-a="pick-folder">تغيير</button>
      <button class="btn small" data-a="open-folder">فتح</button></div></div>
    ${switchRow('تحميل تلقائي', 'أي ملف يبدأ فورًا من غير سؤال', 'autoDownload', s.autoDownload)}
    ${switchRow('اسأل قبل التحميل', 'يسألك قبل كل ملف', 'askDownload', s.askDownload)}
  </div>

  <div class="card">
    <h3>العرض</h3>
    <div class="row"><div class="label"><span>المظهر</span></div>
      <select data-a="set" data-k="theme">
        <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>داكن</option>
        <option value="light" ${s.theme === 'light' ? 'selected' : ''}>فاتح</option>
        <option value="system" ${s.theme === 'system' ? 'selected' : ''}>حسب النظام</option>
      </select></div>
    ${switchRow('حجب الصور', 'أسرع وأوفر للبيانات — بعض الصفحات هتبان ناقصة', 'blockImages', s.blockImages)}
    ${switchRow('وضع الكمبيوتر', 'الموقع يفتكرك داخل من كمبيوتر', 'desktopMode', s.desktopMode)}
  </div>

  <div class="card">
    <h3>الإضافات</h3>
    <div class="row"><div class="label"><span>سكربتات المستخدم</span><small>${scripts.length} سكربت — بيتنفّذ على الصفحات المطابقة</small></div>
      <button class="btn small" data-a="us-add">إضافة سكربت</button></div>
    ${panelData.usForm ? `<div style="padding:10px 0;display:flex;flex-direction:column;gap:6px">
      <input id="usName" type="text" placeholder="اسم السكربت">
      <input id="usMatch" type="text" dir="ltr" placeholder="الموقع (مثال: youtube.com أو *)">
      <textarea id="usCode" dir="ltr" rows="5" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);border-radius:9px;padding:8px;font-size:11px"></textarea>
      <div><button class="btn small accent" data-a="us-save">حفظ</button>
      <button class="btn small" data-a="us-cancel">إلغاء</button></div></div>` : ''}
    ${scripts.map((x) => `<div class="row"><div class="label"><span>${esc(x.name || 'سكربت')}</span><small dir="ltr">${esc(x.match || '*')}</small></div>
      <button class="btn small danger" data-a="us-del" data-v="${esc(x.id)}">حذف</button></div>`).join('')}
  </div>

  <div class="card">
    <h3>البيانات</h3>
    <div class="row"><div class="label"><span>حذف بيانات التصفح</span><small>تاريخ، كوكيز، كاش، مفضلة</small></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn small" data-a="clear" data-v="history">التاريخ</button>
        <button class="btn small" data-a="clear" data-v="cookies">الكوكيز</button>
        <button class="btn small" data-a="clear" data-v="cache">الكاش</button>
        <button class="btn small danger" data-a="clear" data-v="bookmarks">المفضلة</button>
      </div></div>
  </div>

  <div class="card">
    <h3>عن التطبيق</h3>
    <div class="row"><div class="label"><span>الإصدار</span></div><span class="val">${esc(state.versions.app)} — Electron ${esc(state.versions.electron)}</span></div>
    <div class="row"><div class="label"><span>محرك الحجب</span></div><span class="val">${(state.adblock.filters || 0).toLocaleString('en')} قاعدة · ${(state.adblock.hosts || 0).toLocaleString('en')} مضيف</span></div>
    <div class="row"><div class="label"><span>حماية المواقع الضارة</span></div><span class="val">${(state.safety.hosts || 0).toLocaleString('en')} موقع</span></div>
    <div class="row"><div class="label"><span>التشخيص</span><small>محرك التحميل، السجل، وبيانات النظام</small></div>
      <button class="btn small" data-a="panel:about">افتح التشخيص</button></div>
  </div>`)
}

function downloadsHtml() {
  const list = state.downloads || []
  const rows = list.length ? list.map((d) => {
    const pill = d.state === 'done' ? '<span class="badgepill done">خلص</span>'
      : d.state === 'error' ? '<span class="badgepill err">فشل</span>'
      : d.state === 'paused' ? '<span class="badgepill">موقوف</span>'
      : d.state === 'waiting' ? '<span class="badgepill">مستني مكان الحفظ</span>'
      : d.state === 'cancelled' ? '<span class="badgepill">اتلغى</span>' : '<span class="badgepill">بيتحمّل</span>'
    const acts = []
    if (d.state === 'downloading' && d.kind !== 'media') acts.push(`<button class="btn small" data-a="dl" data-id="${d.id}" data-v="pause">إيقاف</button>`)
    if (d.state === 'paused') acts.push(`<button class="btn small accent" data-a="dl" data-id="${d.id}" data-v="resume">استكمال</button>`)
    if (d.state === 'downloading' || d.state === 'paused') acts.push(`<button class="btn small danger" data-a="dl" data-id="${d.id}" data-v="cancel">إلغاء</button>`)
    if (d.state === 'done') {
      acts.push(`<button class="btn small" data-a="dl" data-id="${d.id}" data-v="open">فتح</button>`)
      acts.push(`<button class="btn small" data-a="dl" data-id="${d.id}" data-v="reveal">مكان الملف</button>`)
    }
    acts.push(`<button class="btn small danger" data-a="dl" data-id="${d.id}" data-v="remove">حذف</button>`)
    return `<div class="dl">
      <div class="top"><span class="name">${esc(d.name)} ${d.duplicate ? '<span class="badgepill">اتنزّل قبل كده</span>' : ''}</span>
        <span class="meta">${pill} <span dir="ltr">${d.state === 'downloading' ? `${d.percent}% · ${esc(d.speed || '')} ${d.eta ? '· ' + esc(d.eta) : ''}` : esc(d.sizeLabel || '')}</span></span></div>
      <div class="bar"><i style="width:${d.percent || 0}%"></i></div>
      ${d.error ? `<small style="color:var(--danger)">${esc(d.error)}</small>` : ''}
      <div class="acts">${acts.join('')}</div>
    </div>`
  }).join('') : '<div class="empty">مفيش تحميلات لسه</div>'
  return panelShell('التحميلات', `
    <div class="card">
      <div class="row"><div class="label"><span>مجلد الحفظ</span><small>${esc(state.settings.downloadDir)}</small></div>
        <div style="display:flex;gap:6px"><button class="btn small" data-a="pick-folder">تغيير</button>
        <button class="btn small" data-a="open-folder">فتح المجلد</button></div></div>
      ${rows}
    </div>`)
}

function historyHtml() {
  const h = panelData.history
  if (!h) return panelShell('التاريخ', '<div class="empty">بجيب التاريخ…</div>')
  const rows = h.length ? h.map((x) => `<div class="listrow">
      <div class="l"><b>${esc(x.title || x.url)}</b><small dir="ltr">${esc(x.url)}</small></div>
      <div style="display:flex;gap:6px">
        <button class="btn small" data-a="open-url" data-v="${esc(x.url)}">فتح</button>
        <button class="btn small danger" data-a="hist-del" data-v="${esc(x.id)}">حذف</button>
      </div></div>`).join('') : '<div class="empty">مفيش تاريخ</div>'
  return panelShell('التاريخ', `<div class="card">
    <div class="row"><div class="label"><span>${h.length} زيارة</span></div>
      <button class="btn small danger" data-a="hist-clear">امسح التاريخ كله</button></div>${rows}</div>`)
}

function bookmarksHtml() {
  const b = panelData.bookmarks
  if (!b) return panelShell('المفضلة', '<div class="empty">بجيب المفضلة…</div>')
  const rows = b.length ? b.map((x) => `<div class="listrow">
      <div class="l"><b>${esc(x.title || x.url)}</b><small dir="ltr">${esc(x.url)}</small></div>
      <div style="display:flex;gap:6px">
        <button class="btn small" data-a="open-url" data-v="${esc(x.url)}">فتح</button>
        <button class="btn small danger" data-a="bm-del" data-v="${esc(x.url)}">حذف</button>
      </div></div>`).join('') : '<div class="empty">مفيش مفضلة لسه — دوس النجمة في الشريط</div>'
  return panelShell('المفضلة', `<div class="card">${rows}</div>`)
}

function mediaHtml() {
  const m = state.media || {}
  if (m.loading) return panelShell('تحميل من الصفحة', '<div class="card"><div class="empty">بجيب الجودات… المرة الأولى ممكن تاخد ثواني</div></div>')
  if (m.error) return panelShell('تحميل من الصفحة', `<div class="card">
    <div class="empty">${esc(m.error)}</div>
    <div class="row"><div class="label"><small dir="ltr">${esc(m.url || '')}</small></div>
      <button class="btn small" data-a="media-retry">جرّب تاني</button></div></div>`)
  const d = m.data
  if (!d) return panelShell('تحميل من الصفحة', '<div class="card"><div class="empty">افتح صفحة فيها فيديو الأول</div></div>')
  const group = (kind, title) => {
    const items = d.formats.filter((f) => f.kind === kind)
    if (!items.length) return ''
    return `<div class="grouphead">${title}</div>` + items.map((f) => `<div class="fmt">
      <div class="fl"><b>${esc(f.label)}</b><small>${esc(f.sizeLabel || '')} ${f.kind === 'video' ? '· من غير صوت (ملف منفصل)' : ''}</small></div>
      <button class="btn small accent" data-a="media-dl" data-f="${esc(f.id)}">تحميل</button></div>`).join('')
  }
  const jobs = (state.downloads || []).filter((d) => d.kind === 'media' && d.state === 'downloading').map((j) => `<div class="dl">
      <div class="top"><span class="name">${esc(j.name)}</span><span class="meta" dir="ltr">${j.percent || 0}% · ${esc(j.speed || '')} ${j.eta ? '· ' + esc(j.eta) : ''}</span></div>
      <div class="bar"><i style="width:${j.percent || 0}%"></i></div></div>`).join('')
  const dup = panelData.dup
  const dupBar = dup && dup.url === d.url ? `<div class="row" style="background:rgba(255,193,7,.12);border-radius:10px;padding:10px;margin:8px 0">
      <div class="label"><span>الفيديو ده اتنزّل قبل كده</span><small>${esc(dup.name)}</small></div>
      <button class="btn small accent" data-a="media-force" data-f="${esc(dup.formatId || '')}">تحميل تاني</button>
    </div>` : ''
  return panelShell('تحميل من الصفحة', `<div class="card">
    <div class="row"><div class="label"><span>${esc(d.title || 'فيديو')}</span><small dir="ltr">${esc(d.url)}</small></div>
      <span class="val">${d.formats.length} جودة</span></div>
    ${dupBar}
    ${jobs}
    ${group('both', 'صوت وصورة')}
    ${group('video', 'فيديو بس')}
    ${group('audio', 'صوت بس')}
    <div class="row"><div class="label"><small>الملف بيتحفظ في مجلد التحميل اللي في الإعدادات</small></div>
      <div style="display:flex;gap:6px"><button class="btn small" data-a="goby-get">افتح بـ Goby Get</button>
      <button class="btn small" data-a="open-folder">فتح المجلد</button></div></div>
  </div>`)
}

function aboutHtml() {
  const d = panelData.diag
  const body = d ? `
    <div class="card">
      <div class="row"><div class="label"><span>الإصدار</span></div><span class="val">${esc(d.versions.app)}</span></div>
      <div class="row"><div class="label"><span>Electron / Chromium</span></div><span class="val">${esc(d.versions.electron)} / ${esc(d.versions.chrome)}</span></div>
      <div class="row"><div class="label"><span>النظام</span></div><span class="val">${esc(d.platform)} ${esc(d.arch)}</span></div>
      <div class="row"><div class="label"><span>محرك التحميل yt-dlp</span><small dir="ltr">${esc(d.ytdlp.path || 'مش موجود')}</small></div>
        <span class="val">${d.ytdlp.version ? esc(d.ytdlp.version) : 'مش شغال'}</span></div>
      <div class="row"><div class="label"><span>محرك الحجب</span></div><span class="val">${d.adblock.filters} قاعدة · ${d.adblock.hosts} مضيف</span></div>
      <div class="row"><div class="label"><span>قائمة المواقع الضارة</span></div><span class="val">${d.safety.hosts} موقع</span></div>
      <div class="row"><div class="label"><span>مجلد التحميل</span></div><span class="val" dir="ltr">${esc(d.downloadDir)}</span></div>
      <div class="row"><div class="label"><span>سجل الأعطال</span></div>
        <div style="display:flex;gap:6px"><button class="btn small" data-a="crash-refresh">تحديث</button>
        <button class="btn small danger" data-a="crash-clear">مسح</button></div></div>
      <pre>${esc(panelData.crash || 'مفيش أعطال مسجلة — التطبيق فتح من غير مشاكل')}</pre>
    </div>` : '<div class="card"><div class="empty">بجمع التشخيص…</div></div>'
  return panelShell('عن التطبيق والتشخيص', body)
}

function renderFind() {
  const bar = el('findbar')
  if (!state || !state.find || !state.find.visible) { bar.classList.add('hidden'); return }
  bar.classList.remove('hidden')
  el('findcount').textContent = `${state.find.current || 0}/${state.find.matches || 0}`
}

function renderDownloads() { if (state && state.panel === 'downloads') renderPanel() }

/* ------------------------------------------------ events */

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-a]')
  if (!t) {
    if (menuOpen && !e.target.closest('#menu') && !e.target.closest('#menubtn')) {
      menuOpen = false
      el('menu').classList.add('hidden')
    }
    return
  }
  const a = t.dataset.a
  const v = t.dataset.v
  if (a === 'tab:close') { api.invoke('tab:close', Number(v)); return }
  if (a === 'panel:close') { api.invoke('panel:close'); return }
  if (a === 'panel:open') { api.invoke('panel:open', v); return }
  if (a === 'set') {
    if (t.tagName === 'SELECT') {
      api.invoke('settings:set', { key: t.dataset.k, value: t.value })
    } else {
      const key = t.dataset.k
      const next = !state.settings[key]
      api.invoke('settings:set', { key, value: next })
      if (key === 'askDownload' && next) api.invoke('settings:set', { key: 'autoDownload', value: false })
      if (key === 'autoDownload' && next) api.invoke('settings:set', { key: 'askDownload', value: false })
    }
    return
  }
  if (a === 'set-home') {
    const val = el('homeInput').value.trim()
    if (val) { api.invoke('settings:set', { key: 'homeUrl', value: val }); toast('اتحفظت الصفحة الرئيسية') }
    return
  }
  if (a === 'pick-folder') { await api.invoke('settings:pick-folder'); renderPanel(); return }
  if (a === 'open-folder') { api.invoke('downloads:folder'); return }
  if (a === 'clear') {
    const opts = { history: false, cookies: false, cache: false, bookmarks: false }
    opts[v] = true
    await api.invoke('settings:clear', opts)
    panelData.history = null
    panelData.bookmarks = null
    renderPanel(true)
    return
  }
  if (a === 'allowed-clear') { api.invoke('settings:set', { key: 'allowedSites', value: [] }); return }
  if (a === 'tab:new-incognito') { api.invoke('tab:new', { incognito: true, url: state.settings.homeUrl }); return }
  if (a === 'dl') {
    await api.invoke('downloads:action', { id: t.dataset.id, action: v })
    return
  }
  if (a === 'open-url') { api.invoke('nav:go', v); api.invoke('panel:close'); return }
  if (a === 'hist-del') { await api.invoke('history:delete', v); panelData.history = await api.invoke('history:list'); renderPanel(); return }
  if (a === 'hist-clear') { await api.invoke('history:clear'); panelData.history = []; renderPanel(); return }
  if (a === 'bm-del') { await api.invoke('bookmarks:toggle'); panelData.bookmarks = await api.invoke('bookmarks:list'); renderPanel(); return }
  if (a === 'media-retry') { api.invoke('media:probe', state.media.url); return }
  if (a === 'goby-get') { const r = await api.invoke('goby:get', state.media && state.media.url ? state.media.url : ''); if (r) toast('اتفتح في Goby Get'); return }
  if (a === 'media-dl') {
    panelData.dup = null
    const res = await api.invoke('media:download', { url: state.media.data.url, formatId: t.dataset.f, title: state.media.data.title })
    if (res && res.duplicate) toast('ده اتنزّل قبل كده — دوس «تحميل تاني» لو عايز نسخة جديدة')
    return
  }
  if (a === 'media-force') {
    panelData.dup = null
    await api.invoke('media:download', { url: state.media.data.url, formatId: t.dataset.f || undefined, title: state.media.data.title, force: true })
    return
  }
  if (a === 'us-add') { panelData.usForm = true; renderPanel(true); return }
  if (a === 'us-cancel') { panelData.usForm = false; renderPanel(true); return }
  if (a === 'us-save') {
    const name = el('usName').value.trim()
    const match = el('usMatch').value.trim() || '*'
    const code = el('usCode').value
    if (!code.trim()) { toast('اكتب كود السكربت'); return }
    await api.invoke('userscripts:save', { name: name || 'سكربت', match, code })
    panelData.usForm = false
    renderPanel(true)
    return
  }
  if (a === 'us-del') { await api.invoke('userscripts:delete', v); renderPanel(); return }
  if (a === 'crash-refresh') { panelData.crash = await api.invoke('crashlog:read'); renderPanel(true); return }
  if (a === 'crash-clear') { await api.invoke('crashlog:clear'); panelData.crash = ''; renderPanel(true); return }
})

document.querySelectorAll('[data-act]').forEach((b) => {
  b.addEventListener('click', () => {
    const act = b.dataset.act
    if (act === 'reload' && state && state.loading) api.invoke('nav:action', 'stop')
    else api.invoke('nav:action', act)
  })
})

el('newtab').addEventListener('click', () => api.invoke('tab:new', { url: state ? state.settings.homeUrl : '' }))
el('shield').addEventListener('click', () => api.invoke('shield:toggle-site'))
el('star').addEventListener('click', async () => { await api.invoke('bookmarks:toggle'); panelData.bookmarks = null })
el('mediabtn').addEventListener('click', () => api.invoke('media:probe'))
el('dlbtn').addEventListener('click', () => api.invoke('panel:open', state.panel === 'downloads' ? null : 'downloads'))
el('menubtn').addEventListener('click', () => {
  menuOpen = !menuOpen
  el('menu').classList.toggle('hidden', !menuOpen)
})

el('menu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-m]')
  if (!b) return
  const m = b.dataset.m
  menuOpen = false
  el('menu').classList.add('hidden')
  if (m === 'tab:new') api.invoke('tab:new', { url: state.settings.homeUrl })
  else if (m === 'tab:new-incognito') api.invoke('tab:new', { url: state.settings.homeUrl, incognito: true })
  else if (m === 'media') api.invoke('media:probe')
  else if (m === 'find') { api.invoke('panel:open', 'find'); }
  else if (m === 'reader') api.invoke('reader:toggle')
  else if (m === 'desktop') api.invoke('settings:set', { key: 'desktopMode', value: !state.settings.desktopMode })
  else if (m === 'copy') { const a = state.tabs.find((t) => t.id === state.activeId); if (a) { api.invoke('clipboard:write', a.url); toast('اتنسخ الرابط') } }
  else if (m.startsWith('panel:')) api.invoke('panel:open', m.split(':')[1])
})

const addr = el('address')
addr.addEventListener('focus', () => addr.select())
addr.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const val = addr.value.trim()
    if (val) api.invoke('nav:go', val)
    addr.blur()
  } else if (e.key === 'Escape') {
    addr.blur()
  }
})

const findInput = el('findinput')
findInput.addEventListener('input', () => api.invoke('find:start', findInput.value))
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') api.invoke('find:next', e.shiftKey ? 'prev' : 'next')
  if (e.key === 'Escape') api.invoke('find:stop')
})
el('findnext').addEventListener('click', () => api.invoke('find:next', 'next'))
el('findprev').addEventListener('click', () => api.invoke('find:next', 'prev'))
el('findclose').addEventListener('click', () => api.invoke('find:stop'))

document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.altKey) {
    if (e.key === 'Escape' && state && state.panel) api.invoke('panel:close')
    return
  }
  const k = e.key.toLowerCase()
  if (k === 't') { e.preventDefault(); api.invoke('tab:new', { url: state.settings.homeUrl }) }
  else if (k === 'w') { e.preventDefault(); api.invoke('tab:close', state.activeId) }
  else if (k === 'l') { e.preventDefault(); addr.focus(); addr.select() }
  else if (k === 'f') { e.preventDefault(); api.invoke('panel:open', 'find') }
  else if (k === 'j') { e.preventDefault(); api.invoke('panel:open', 'downloads') }
  else if (k === 'h') { e.preventDefault(); api.invoke('panel:open', 'history') }
  else if (k === 'd') { e.preventDefault(); api.invoke('bookmarks:toggle'); panelData.bookmarks = null }
  else if (k === 'n' && e.shiftKey) { e.preventDefault(); api.invoke('tab:new', { url: state.settings.homeUrl, incognito: true }) }
  else if (k === 'r') { e.preventDefault(); api.invoke('nav:action', 'reload') }
})

setTimeout(() => api.invoke('state:get'), 120)
