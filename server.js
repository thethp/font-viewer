#!/usr/bin/env node
/**
 * Font Viewer — preview fonts installed in ~/Library/Fonts
 * Usage:  node font-viewer/server.js
 * Open:   http://localhost:7777  (Chrome recommended)
 */

const http   = require('http');
const fs     = require('fs/promises');
const path   = require('path');
const os     = require('os');
const { URL } = require('url');

const FONTS_DIR = path.join(os.homedir(), 'Library', 'Fonts');
const PORT      = 7777;

// ─────────────────────────────────────────────────────────────
// Binary helpers
// ─────────────────────────────────────────────────────────────
const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => (((b[o] << 24) | (b[o+1] << 16) | (b[o+2] << 8) | b[o+3]) >>> 0);

function decodeString(buf, off, len, platformID, encodingID) {
  const bytes = buf.slice(off, off + len);
  if (platformID === 3 && encodingID === 1) {
    // UTF-16BE → swap to UTF-16LE
    const le = Buffer.alloc(bytes.length);
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      le[i]   = bytes[i + 1];
      le[i+1] = bytes[i];
    }
    return le.toString('utf16le').replace(/\0/g, '').trim();
  }
  return bytes.toString('latin1').replace(/\0/g, '').trim();
}

function parseNameTable(buf) {
  try {
    const count     = u16(buf, 2);
    const strBase   = u16(buf, 4);
    const names     = {};   // nameID → { value, priority }

    for (let i = 0; i < count; i++) {
      const r          = 6 + i * 12;
      const platformID = u16(buf, r);
      const encodingID = u16(buf, r + 2);
      const languageID = u16(buf, r + 4);
      const nameID     = u16(buf, r + 6);
      const len        = u16(buf, r + 8);
      const sOff       = u16(buf, r + 10);

      if (![1, 2, 16, 17].includes(nameID)) continue;

      const win = (platformID === 3 && encodingID === 1 && languageID === 0x0409);
      const mac = (platformID === 1 && encodingID === 0 && languageID === 0);
      if (!win && !mac) continue;

      const priority = win ? 2 : 1;
      if (names[nameID] && names[nameID].priority >= priority) continue;

      const value = decodeString(buf, strBase + sOff, len, platformID, encodingID);
      if (value) names[nameID] = { value, priority };
    }

    return {
      family: (names[16] || names[1])?.value || null,
      style:  (names[17] || names[2])?.value || 'Regular',
    };
  } catch {
    return null;
  }
}

async function extractFontInfo(filePath) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');

    const hdr = Buffer.alloc(16);
    await fh.read(hdr, 0, 16, 0);

    let base = 0;
    const sig = hdr.slice(0, 4).toString('ascii');

    if (sig === 'ttcf') {
      const ob = Buffer.alloc(4);
      await fh.read(ob, 0, 4, 12);
      base = u32(ob, 0);
      await fh.read(hdr, 0, 12, base);
    }

    const sfntSig = u32(hdr, 0);
    const valid   = ['OTTO', 'true', 'typ1'].includes(hdr.slice(0,4).toString('ascii'))
                  || sfntSig === 0x00010000;
    if (!valid) return null;

    const numTables = u16(hdr, 4);
    if (numTables < 1 || numTables > 256) return null;

    const dir = Buffer.alloc(numTables * 16);
    await fh.read(dir, 0, numTables * 16, base + 12);

    let nameOff = -1, nameLen = -1;
    for (let i = 0; i < numTables; i++) {
      const tag = dir.slice(i * 16, i * 16 + 4).toString('ascii');
      if (tag === 'name') {
        nameOff = u32(dir, i * 16 + 8);
        nameLen = u32(dir, i * 16 + 12);
        break;
      }
    }
    if (nameOff < 0 || nameLen < 6 || nameLen > 524288) return null;

    const nameBuf = Buffer.alloc(nameLen);
    await fh.read(nameBuf, 0, nameLen, nameOff);

    return parseNameTable(nameBuf);
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// ─────────────────────────────────────────────────────────────
// Scanner
// ─────────────────────────────────────────────────────────────
const STYLE_ORDER = ['Thin','ExtraLight','Light','Regular','Medium','SemiBold','Bold','ExtraBold','Black'];
function styleRank(s) {
  const base = s.replace(/\s*(Italic|Oblique)/i, '').trim();
  const idx  = STYLE_ORDER.findIndex(k => k.toLowerCase() === base.toLowerCase());
  const isItalic = /italic|oblique/i.test(s);
  return (idx < 0 ? 50 : idx) * 2 + (isItalic ? 1 : 0);
}

async function scanFonts() {
  const files     = await fs.readdir(FONTS_DIR);
  const fontFiles = files.filter(f => /\.(ttf|otf|ttc)$/i.test(f));

  process.stdout.write(`Scanning ${fontFiles.length} font files...\n`);

  const results = await Promise.all(
    fontFiles.map(async filename => {
      const info = await extractFontInfo(path.join(FONTS_DIR, filename));
      return { filename, info };
    })
  );

  const familyMap = {};

  for (const { filename, info } of results) {
    let family, style;

    if (info?.family) {
      family = info.family;
      style  = info.style;
    } else {
      // Fallback: derive from filename
      const base  = path.basename(filename, path.extname(filename));
      // Split on first hyphen or underscore
      const dash  = base.search(/[-_]/);
      if (dash > 0) {
        family = base.slice(0, dash).replace(/([a-z])([A-Z])/g, '$1 $2');
        style  = base.slice(dash + 1).replace(/[-_]/g, ' ');
      } else {
        family = base.replace(/([a-z])([A-Z])/g, '$1 $2');
        style  = 'Regular';
      }
    }

    const key = family.toLowerCase().replace(/\s+/g, '-');
    if (!familyMap[key]) familyMap[key] = { name: family, variants: [] };
    familyMap[key].variants.push({ style, file: filename });
  }

  const families = Object.values(familyMap)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(fam => ({
      ...fam,
      variants: fam.variants.sort((a, b) => styleRank(a.style) - styleRank(b.style)),
    }));

  process.stdout.write(`Found ${families.length} font families.\n`);
  return families;
}

// ─────────────────────────────────────────────────────────────
// HTML
// ─────────────────────────────────────────────────────────────
function buildHTML(families) {
  const data = JSON.stringify(families);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Font Viewer</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:#f2f2f2;
  --card:#fff;
  --border:#ddd;
  --text:#1a1a1a;
  --muted:#888;
  --accent:#111;
  --bar:#fff;
}
body{font-family:-apple-system,BlinkMacSystemFont,Arial,sans-serif;background:var(--bg);color:var(--text);min-height:100vh}

/* ── top bar */
#topbar{
  position:sticky;top:0;z-index:100;
  background:var(--bar);border-bottom:1px solid var(--border);
  padding:8px 16px;display:flex;align-items:center;gap:10px;
  box-shadow:0 1px 4px rgba(0,0,0,.08);
}
#topbar h1{font-size:15px;font-weight:700;letter-spacing:-.3px;white-space:nowrap;margin-right:4px}

/* filter dropdown */
.filter-wrap{position:relative}
#filter-btn{
  border:1px solid var(--border);background:#fff;
  padding:5px 10px;border-radius:5px;cursor:pointer;
  font-size:12px;display:flex;align-items:center;gap:5px;white-space:nowrap;
}
#filter-btn:hover{background:#f7f7f7}
#filter-panel{
  display:none;position:absolute;top:calc(100% + 5px);left:0;
  background:#fff;border:1px solid var(--border);border-radius:7px;
  box-shadow:0 6px 18px rgba(0,0,0,.14);width:230px;max-height:380px;
  overflow-y:auto;z-index:300;
}
#filter-panel.open{display:block}
.fp-head{
  display:flex;align-items:center;padding:7px 10px;
  border-bottom:1px solid var(--border);position:sticky;top:0;background:#fff;
  font-size:11px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.4px;
  gap:8px;
}
.fp-head span{flex:1}
.fp-actions{display:flex;gap:6px}
.fp-actions button{border:none;background:none;cursor:pointer;color:#0066cc;font-size:12px;padding:0}
.fp-actions button:hover{text-decoration:underline}
.fp-item{
  padding:5px 10px;display:flex;align-items:center;gap:7px;cursor:pointer;font-size:13px;
}
.fp-item:hover{background:#f7f7f7}
.fp-item input{cursor:pointer}

/* global text input */
#global-text{
  flex:1;min-width:0;border:1px solid var(--border);border-radius:5px;
  padding:5px 9px;font-size:13px;font-family:inherit;outline:none;
  background:#fff;
}
#global-text:focus{border-color:#999}

#count-badge{font-size:11px;color:var(--muted);white-space:nowrap}

/* ── list */
#font-list{
  max-width:940px;margin:16px auto;padding:0 16px;
  display:flex;flex-direction:column;gap:6px;
}

/* ── card */
.fc{background:var(--card);border:1px solid var(--border);border-radius:8px;overflow:hidden}
.fc.filtered{display:none}

.fc-head{
  display:flex;align-items:center;gap:8px;padding:7px 12px;
  background:#fafafa;border-bottom:1px solid var(--border);
}
.fc-dismiss{
  border:none;background:none;cursor:pointer;color:#ccc;
  font-size:15px;line-height:1;padding:1px 3px;flex-shrink:0;
  border-radius:3px;font-family:inherit;
}
.fc-dismiss:hover{color:#d44;background:#fee}

.fc-name{
  font-family:Arial,sans-serif;font-size:13px;font-weight:600;
  flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}

.fc-controls{display:flex;align-items:center;gap:8px;flex-shrink:0}

.fc-select{
  border:1px solid var(--border);border-radius:4px;padding:3px 6px;
  font-size:12px;background:#fff;max-width:170px;cursor:pointer;
  font-family:inherit;
}
.fc-select:disabled{opacity:.5;cursor:default}

.fc-single{font-size:12px;color:var(--muted);padding:3px 6px}

.size-wrap{display:flex;align-items:center;gap:5px}
input[type=range].size-slider{
  width:80px;cursor:pointer;accent-color:#444;
  -webkit-appearance:none;height:4px;border-radius:2px;
  background:linear-gradient(to right,#444 var(--pct,40%),#ccc var(--pct,40%));
  outline:none;
}
input[type=range].size-slider::-webkit-slider-thumb{
  -webkit-appearance:none;width:14px;height:14px;border-radius:50%;
  background:#444;cursor:pointer;
}
.size-display{font-size:12px;color:var(--muted);min-width:36px;text-align:right}

/* ── preview */
.fc-preview{
  padding:18px 20px;outline:none;
  word-break:break-word;white-space:pre-wrap;
  cursor:text;line-height:1.25;
  min-height:56px;
}
.fc-preview:focus{background:#fffffc}
.fc-preview:empty:before{content:attr(data-ph);color:#ccc;pointer-events:none}
</style>
</head>
<body>

<div id="topbar">
  <h1>Font Viewer</h1>

  <div class="filter-wrap">
    <button id="filter-btn">▾ <span id="vis-count">0</span> families</button>
    <div id="filter-panel">
      <div class="fp-head">
        <span>Show / hide</span>
        <div class="fp-actions">
          <button id="btn-all">All</button>
          <button id="btn-none">None</button>
        </div>
      </div>
      <div id="fp-list"></div>
    </div>
  </div>

  <input id="global-text" type="text"
    value="The quick brown fox jumps over the lazy dog."
    placeholder="Sample text for all fonts…">
</div>

<div id="font-list"></div>

<script>
const FONTS = ${data};

// unique CSS name per file
function cn(file){ return 'fv_' + file.replace(/[^a-zA-Z0-9]/g,'_') }

// Inject @font-face rules
const styleEl = document.createElement('style');
styleEl.textContent = FONTS.flatMap(f =>
  f.variants.map(v => {
    const ext = v.file.split('.').pop().toLowerCase();
    const fmt = {ttf:'truetype',otf:'opentype',ttc:'truetype'}[ext] || 'truetype';
    return \`@font-face{font-family:"\${cn(v.file)}";src:url("/font/\${encodeURIComponent(v.file)}") format("\${fmt}")}\`;
  })
).join('\\n');
document.head.appendChild(styleEl);

// ── State
const cardMap   = {};  // key → card element
const previewMap = {}; // key → preview div

// ── Helpers
function setSliderBg(slider) {
  const pct = ((slider.value - slider.min) / (slider.max - slider.min) * 100).toFixed(1);
  slider.style.setProperty('--pct', pct + '%');
}

function updateVisCount() {
  const total   = document.querySelectorAll('.fp-item input').length;
  const visible = document.querySelectorAll('.fp-item input:checked').length;
  document.getElementById('vis-count').textContent =
    visible === total ? total : visible + '/' + total;
}

// ── Build cards
const DEFAULT_TEXT = document.getElementById('global-text').value;
const DEFAULT_SIZE = 36;

FONTS.forEach(fam => {
  const key = fam.name.toLowerCase().replace(/\\s+/g,'-');

  const card = document.createElement('div');
  card.className = 'fc';
  card.dataset.key = key;
  cardMap[key] = card;

  // — header
  const head = document.createElement('div');
  head.className = 'fc-head';

  const dismissBtn = document.createElement('button');
  dismissBtn.className = 'fc-dismiss';
  dismissBtn.title = 'Hide this font (restore from dropdown)';
  dismissBtn.textContent = '×';

  const nameEl = document.createElement('span');
  nameEl.className = 'fc-name';
  nameEl.title = fam.name;
  nameEl.textContent = fam.name;

  const ctrl = document.createElement('div');
  ctrl.className = 'fc-controls';

  // variant selector
  let getFile;
  if (fam.variants.length > 1) {
    const sel = document.createElement('select');
    sel.className = 'fc-select';
    fam.variants.forEach(v => {
      const o = document.createElement('option');
      o.value = v.file;
      o.textContent = v.style;
      sel.appendChild(o);
    });
    getFile = () => sel.value;
    sel.addEventListener('change', () => {
      preview.style.fontFamily = '"' + cn(sel.value) + '"';
    });
    ctrl.appendChild(sel);
  } else {
    const lbl = document.createElement('span');
    lbl.className = 'fc-single';
    lbl.textContent = fam.variants[0].style;
    getFile = () => fam.variants[0].file;
    ctrl.appendChild(lbl);
  }

  // size slider
  const sizeWrap = document.createElement('div');
  sizeWrap.className = 'size-wrap';

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.className = 'size-slider';
  slider.min = 10; slider.max = 200; slider.value = DEFAULT_SIZE;
  setSliderBg(slider);

  const sizeDisp = document.createElement('span');
  sizeDisp.className = 'size-display';
  sizeDisp.textContent = DEFAULT_SIZE + 'px';

  slider.addEventListener('input', () => {
    preview.style.fontSize = slider.value + 'px';
    sizeDisp.textContent = slider.value + 'px';
    setSliderBg(slider);
  });

  sizeWrap.appendChild(slider);
  sizeWrap.appendChild(sizeDisp);
  ctrl.appendChild(sizeWrap);

  head.appendChild(dismissBtn);
  head.appendChild(nameEl);
  head.appendChild(ctrl);

  // — preview
  const preview = document.createElement('div');
  preview.className = 'fc-preview';
  preview.contentEditable = 'true';
  preview.dataset.ph = 'Click to edit…';
  preview.textContent = DEFAULT_TEXT;
  preview.style.fontFamily = '"' + cn(fam.variants[0].file) + '"';
  preview.style.fontSize = DEFAULT_SIZE + 'px';

  let manualEdit = false;
  preview.addEventListener('input', () => { manualEdit = true; });

  previewMap[key] = { el: preview, isManual: () => manualEdit };

  dismissBtn.addEventListener('click', () => {
    card.classList.add('filtered');
    const fpCb = document.querySelector('#fp-list input[data-key="' + key + '"]');
    if (fpCb) fpCb.checked = false;
    updateVisCount();
  });

  card.appendChild(head);
  card.appendChild(preview);
  document.getElementById('font-list').appendChild(card);
});

// ── Filter panel
const fpList = document.getElementById('fp-list');
FONTS.forEach(fam => {
  const key = fam.name.toLowerCase().replace(/\\s+/g,'-');
  const label = document.createElement('label');
  label.className = 'fp-item';

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = true;
  cb.dataset.key = key;
  cb.addEventListener('change', () => {
    const card = cardMap[key];
    if (card) card.classList.toggle('filtered', !cb.checked);
    updateVisCount();
  });

  label.appendChild(cb);
  label.appendChild(document.createTextNode(' ' + fam.name));
  fpList.appendChild(label);
});
updateVisCount();

// ── Filter panel toggle
const filterBtn = document.getElementById('filter-btn');
const filterPanel = document.getElementById('filter-panel');
filterBtn.addEventListener('click', e => {
  e.stopPropagation();
  filterPanel.classList.toggle('open');
});
document.addEventListener('click', e => {
  if (!e.target.closest('.filter-wrap')) filterPanel.classList.remove('open');
});

document.getElementById('btn-all').addEventListener('click', () => {
  fpList.querySelectorAll('input').forEach(cb => {
    cb.checked = true;
    if (cardMap[cb.dataset.key]) cardMap[cb.dataset.key].classList.remove('filtered');
  });
  updateVisCount();
});
document.getElementById('btn-none').addEventListener('click', () => {
  fpList.querySelectorAll('input').forEach(cb => {
    cb.checked = false;
    if (cardMap[cb.dataset.key]) cardMap[cb.dataset.key].classList.add('filtered');
  });
  updateVisCount();
});

// ── Global text
document.getElementById('global-text').addEventListener('input', e => {
  const txt = e.target.value;
  Object.values(previewMap).forEach(({ el, isManual }) => {
    if (!isManual()) el.textContent = txt;
  });
});
</script>
</body>
</html>`;
}

// ─────────────────────────────────────────────────────────────
// HTTP server
// ─────────────────────────────────────────────────────────────
const MIME_TYPES = {
  '.ttf':  'font/ttf',
  '.otf':  'font/otf',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.ttc':  'font/ttf',
};

async function main() {
  const families = await scanFonts();
  const html     = buildHTML(families);

  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, `http://localhost:${PORT}`);

    // ── home page
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // ── font file
    if (pathname.startsWith('/font/')) {
      const filename = decodeURIComponent(pathname.slice(6));
      // security: no path traversal
      if (filename.includes('/') || filename.includes('..') || filename.includes('\0')) {
        res.writeHead(400); res.end('Bad request'); return;
      }
      const filePath = path.join(FONTS_DIR, filename);
      const ext      = path.extname(filename).toLowerCase();
      try {
        const data = await fs.readFile(filePath);
        res.writeHead(200, {
          'Content-Type':  MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(data);
      } catch {
        res.writeHead(404); res.end('Not found');
      }
      return;
    }

    res.writeHead(404); res.end('Not found');
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\n  Font Viewer  →  http://localhost:${PORT}\n`);
    console.log('  Ctrl+C to stop.\n');
  });
}

main().catch(err => { console.error(err); process.exit(1); });
