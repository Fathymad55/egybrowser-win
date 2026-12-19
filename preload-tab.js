'use strict'
// Runs inside every page: floating download button over media, reader mode.
const { ipcRenderer } = require('electron')

let readerState = null

function hasMedia() {
  const vids = document.querySelectorAll('video')
  let count = 0
  for (const v of vids) {
    if (v.readyState >= 1 || v.currentSrc || v.src) count++
  }
  return count
}

function ensureButton() {
  const count = hasMedia()
  ipcRenderer.send('page:media-state', { count })
  let btn = document.getElementById('__egy_dl_btn')
  if (!count) {
    if (btn) btn.remove()
    return
  }
  if (btn) return
  btn = document.createElement('div')
  btn.id = '__egy_dl_btn'
  btn.textContent = '⬇ تحميل الفيديو'
  btn.style.cssText = [
    'position:fixed', 'z-index:2147483647', 'top:14px', 'inset-inline-end:14px',
    'background:linear-gradient(180deg,#2ee08a,#12a05c)', 'color:#04220f',
    'font:600 13px/1 "Segoe UI",Tahoma,sans-serif', 'padding:10px 14px',
    'border-radius:12px', 'box-shadow:0 6px 18px rgba(0,0,0,.35)',
    'cursor:pointer', 'user-select:none'
  ].join(';')
  btn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    ipcRenderer.send('page:download-media')
  })
  document.documentElement.appendChild(btn)
}

setInterval(ensureButton, 4000)
document.addEventListener('DOMContentLoaded', ensureButton)
setTimeout(ensureButton, 1200)

// ---------------------------------------------------------------- reader mode
function toggleReader() {
  if (readerState) {
    document.documentElement.innerHTML = readerState.original
    readerState = null
    return
  }
  try {
    const { Readability } = require('@mozilla/readability')
    const clone = document.cloneNode(true)
    const article = new Readability(clone).parse()
    if (!article || !article.content) {
      ipcRenderer.send('page:toast', 'وضع القراءة مش متاح على الصفحة دي')
      return
    }
    readerState = { original: document.documentElement.innerHTML }
    document.documentElement.innerHTML = `
      <head><meta charset="utf-8"><title>${article.title || ''}</title></head>
      <body style="margin:0;background:#11151b;color:#e8eef6;font:18px/1.9 'Segoe UI',Tahoma,sans-serif">
        <div style="max-width:760px;margin:0 auto;padding:40px 22px">
          <h1 style="font-size:30px;line-height:1.4">${article.title || ''}</h1>
          <div style="opacity:.6;margin-bottom:24px">${article.byline || ''}</div>
          <div class="__reader_body">${article.content}</div>
        </div>
      </body>`
    document.querySelectorAll('.__reader_body img, .__reader_body a').forEach((el) => {
      el.style.maxWidth = '100%'
    })
  } catch (e) {
    ipcRenderer.send('page:toast', 'وضع القراءة فشل: ' + e.message)
  }
}

ipcRenderer.on('reader:toggle', toggleReader)
