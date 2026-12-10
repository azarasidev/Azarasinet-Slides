const http = require('http');
const fs = require('fs');
const path = require('path');

// Azarasinet brand assets, shipped next to server.js. Loaded once at boot;
// if a file is missing the page still works, only the image 404s.
function loadAsset(name) {
  try { return fs.readFileSync(path.join(__dirname, name)); } catch { return null; }
}
const ASSETS = {
  '/azarasinet-logo.png': loadAsset('azarasinet-logo.png'),
  '/seal-icon.png': loadAsset('seal-icon.png'),
  '/favicon.png': loadAsset('seal-icon.png'),
};

const PORT = process.env.PORT || 3000;
const UPSTASH_URL = (process.env.UPSTASH_URL || '').replace(/\/$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_TOKEN || '';
const POST_KEY = process.env.POST_KEY || '';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const MAX_SLIDES = 10;
const MAX_ARCHIVE = 200;
const MAX_IMAGE_BYTES = 900 * 1024; // base64-decoded cap

async function redis(cmd) {
  const r = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

async function getIndex() {
  const v = await redis(['GET', 'azarasi-slides-index']);
  if (!v) return [];
  try { return JSON.parse(v); } catch { return []; }
}

async function getArchiveIndex() {
  const v = await redis(['GET', 'azarasi-slides-archive-index']);
  if (!v) return [];
  try { return JSON.parse(v); } catch { return []; }
}

async function metasFor(index) {
  const out = [];
  for (const id of index) {
    const meta = await redis(['GET', `azarasi-slides-meta:${id}`]);
    if (meta) out.push(JSON.parse(meta));
  }
  return out;
}

// Move ids into the archive index. `ids` is newest-first (the order the
// active index keeps); the archive index is also newest-first, with the
// most recently archived at the front. Beyond MAX_ARCHIVE, the oldest
// archived posts are permanently deleted.
async function archiveIds(ids) {
  if (!ids.length) return;
  const batch = ids.filter((id, i) => ids.indexOf(id) === i);
  const archive = (await getArchiveIndex()).filter((id) => !batch.includes(id));
  const merged = batch.concat(archive);
  const dropped = merged.splice(MAX_ARCHIVE);
  await redis(['SET', 'azarasi-slides-archive-index', JSON.stringify(merged)]);
  for (const old of dropped) {
    await redis(['DEL', `azarasi-slides-img:${old}`]);
    await redis(['DEL', `azarasi-slides-meta:${old}`]);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 3 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(ASSETS, url.pathname)) {
      const buf = ASSETS[url.pathname];
      if (!buf) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      return res.end(buf);
    }

    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }

    if (url.pathname === '/api/images' && req.method === 'GET') {
      const out = await metasFor(await getIndex());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ images: out }));
    }

    if (url.pathname.startsWith('/img/') && req.method === 'GET') {
      const id = url.pathname.slice(5).replace(/[^a-zA-Z0-9-]/g, '');
      const b64 = await redis(['GET', `azarasi-slides-img:${id}`]);
      if (!b64) { res.writeHead(404); return res.end('not found'); }
      const buf = Buffer.from(b64, 'base64');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=300' });
      return res.end(buf);
    }

    if (url.pathname === '/api/post' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      if (POST_KEY && body.key !== POST_KEY) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '合言葉が違います' }));
      }
      const dataUrl = String(body.image || '');
      const m = dataUrl.match(/^data:image\/jpeg;base64,(.+)$/);
      if (!m) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '画像がJPEGではありません' }));
      }
      const b64 = m[1];
      if (b64.length > MAX_IMAGE_BYTES * 1.4) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '画像が大きすぎます' }));
      }
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const meta = {
        id,
        name: String(body.name || '名無しのアザラシ').slice(0, 30),
        caption: String(body.caption || '').slice(0, 60),
        at: new Date().toISOString(),
      };
      await redis(['SET', `azarasi-slides-img:${id}`, b64]);
      await redis(['SET', `azarasi-slides-meta:${id}`, JSON.stringify(meta)]);
      const index = await getIndex();
      index.unshift(id);
      const removed = index.splice(MAX_SLIDES);
      await redis(['SET', 'azarasi-slides-index', JSON.stringify(index)]);
      await archiveIds(removed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, id }));
    }

    if (url.pathname === '/admin' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(ADMIN_PAGE);
    }

    if (url.pathname === '/api/admin/images' && req.method === 'GET') {
      if (!ADMIN_KEY || url.searchParams.get('key') !== ADMIN_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      const out = await metasFor(await getIndex());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ images: out }));
    }

    if (url.pathname === '/api/admin/archive' && req.method === 'GET') {
      if (!ADMIN_KEY || url.searchParams.get('key') !== ADMIN_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      const out = await metasFor(await getArchiveIndex());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ images: out }));
    }

    if (url.pathname === '/api/admin/restore' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      if (!ADMIN_KEY || body.key !== ADMIN_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      const id = String(body.id || '').replace(/[^a-zA-Z0-9-]/g, '');
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'no id' }));
      }
      const archive = await getArchiveIndex();
      if (!archive.includes(id)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'not in archive' }));
      }
      await redis(['SET', 'azarasi-slides-archive-index', JSON.stringify(archive.filter((x) => x !== id))]);
      const index = (await getIndex()).filter((x) => x !== id);
      index.unshift(id);
      const removed = index.splice(MAX_SLIDES);
      await redis(['SET', 'azarasi-slides-index', JSON.stringify(index)]);
      await archiveIds(removed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (url.pathname === '/api/admin/del' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      if (!ADMIN_KEY || body.key !== ADMIN_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      const id = String(body.id || '').replace(/[^a-zA-Z0-9-]/g, '');
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'no id' }));
      }
      const index = (await getIndex()).filter((x) => x !== id);
      await redis(['SET', 'azarasi-slides-index', JSON.stringify(index)]);
      const archive = (await getArchiveIndex()).filter((x) => x !== id);
      await redis(['SET', 'azarasi-slides-archive-index', JSON.stringify(archive)]);
      await redis(['DEL', `azarasi-slides-img:${id}`]);
      await redis(['DEL', `azarasi-slides-meta:${id}`]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PAGE);
    }

    res.writeHead(404);
    res.end('not found');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e && e.message || e) }));
  }
});

// Shared Azarasinet portal look: solid navy, white-ish text, light-blue
// underlined links, thin ruled lines. No cards, shadows or gradients.
const CHROME_CSS = `
  :root {
    color-scheme: dark;
    --bg: #112460;
    --ink: #f2f1ec;
    --ink-soft: #c3c9dd;
    --ink-faint: #97a0bd;
    --accent: #6fc3f2;
    --line: #46548a;
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font-family: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Yu Gothic UI", "Yu Gothic", Meiryo, system-ui, sans-serif;
    font-size: 15.5px;
    line-height: 1.9;
    overflow-x: hidden;
  }
  a { color: var(--accent); text-decoration: underline; text-underline-offset: 0.15em; }
  a:hover { color: var(--ink); }
  img { max-width: 100%; }
  /* 全サービス共通の上部バー（SMP公式サイトと同形式）＋サイト内リンク */
  .topbar { background: #112460; color: #fff; border-bottom: 1px solid var(--line);
            font-size: 0.82rem; line-height: 1.5; }
  .topbar-inner {
    max-width: 1060px; margin: 0 auto; padding: 10px 1.5rem;
    display: flex; flex-wrap: wrap; gap: 0.2rem 1rem; align-items: center;
  }
  .topbar-icon { display: block; width: 30px; height: 30px; border-radius: 20%; flex: 0 0 auto; }
  .topbar-wordmark { display: block; height: 26px; width: auto; max-width: 45vw; }
  .topbar-title { font-size: 1rem; font-weight: 700; white-space: nowrap; margin-right: 0.6rem; }
  .topbar a { white-space: nowrap; }
  .topbar .spacer { flex: 1; }
  .wrap { max-width: 1060px; margin: 0 auto; padding: 0 1.5rem; }
  .hero { padding: clamp(2.6rem, 6vw, 4rem) 0 0; }
  .hero-logo { display: block; width: min(300px, 72vw); height: auto; }
  h1 { font-size: 1.45rem; font-weight: 700; line-height: 1.5; margin: 1.6rem 0 0.6rem; }
  h2 { font-size: 1.02rem; font-weight: 700; line-height: 1.6; margin: 0 0 1.1rem; }
  section { margin-top: 3rem; max-width: 640px; }
  section.wide { max-width: none; }
  .lead { margin: 0; max-width: 640px; }
  .note { font-size: 0.85rem; color: var(--ink-soft); }
  label { display: block; font-size: 0.85rem; color: var(--ink-soft); margin: 1.2rem 0 0.3rem; line-height: 1.6; }
  input[type=text], input[type=password] {
    width: 100%; padding: 0.55rem 0.7rem; font-size: 1rem; line-height: 1.5;
    background: #0d1c4d; color: var(--ink);
    border: 1px solid var(--line); border-radius: 0;
  }
  input[type=text]::placeholder { color: var(--ink-faint); }
  input[type=file] { font-size: 0.95rem; max-width: 100%; color: var(--ink-soft); }
  button {
    background: transparent; color: var(--accent);
    border: 1px solid var(--accent); border-radius: 0;
    padding: 0.55rem 1.6rem; font-size: 1rem; font-weight: 700;
    margin-top: 1.4rem; cursor: pointer;
  }
  button:hover:not(:disabled) { background: var(--accent); color: var(--bg); }
  button:disabled { opacity: .5; cursor: default; }
  #preview { display: none; margin-top: 0.8rem; border: 1px solid var(--line); }
  #msg { margin-top: 0.8rem; font-size: 0.92rem; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1.2rem 1rem; }
  .grid figure { margin: 0; min-width: 0; }
  .grid img { display: block; width: 100%; height: auto; border: 1px solid var(--line); }
  .grid figcaption { font-size: 0.8rem; color: var(--ink-soft); margin-top: 0.3rem; line-height: 1.6; word-break: break-all; }
  .grid button { margin-top: 0.4rem; padding: 0.3rem 0.9rem; font-size: 0.85rem; }
  button.del { color: #ff9d9d; border-color: #ff9d9d; }
  button.del:hover:not(:disabled) { background: #ff9d9d; color: var(--bg); }
  footer {
    margin-top: 4rem; padding: 1.6rem 0 3rem;
    border-top: 1px solid var(--line);
    font-size: 0.85rem; color: var(--ink-soft);
  }
  footer p { margin: 0; }
  @media (max-width: 720px) {
    .wrap { padding: 0 1.15rem; }
    .topbar-inner { padding: 8px 1.15rem; gap: 0.2rem 0.8rem; }
    .topbar-wordmark { height: 22px; max-width: 34vw; }
    .hero { padding-top: 2.2rem; }
    section { margin-top: 2.6rem; }
  }
`;

const TOPBAR = `<nav class="topbar" aria-label="サイト内リンク">
  <div class="topbar-inner">
    <img class="topbar-icon" src="/seal-icon.png" alt="" width="128" height="128">
    <img class="topbar-wordmark" src="/azarasinet-logo.png" alt="azarasinet">
    <span class="topbar-title">Azarasinet Slides</span>
    <a href="https://azarasi.f5.si/">あざらしSMP</a>
    <a href="https://minecraft-mcworld.com/273314/">あざらしPvP</a>
    <span class="spacer"></span>
    <a href="https://status.azarasi.f5.si">Status</a>
  </div>
</nav>`;

const FOOTER = `<footer><p>© Azarasinet — あざらしの個人ネットワーク</p></footer>`;

const PAGE = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#112460">
<title>スクショ投稿 | Azarasinet</title>
<link rel="icon" href="/favicon.png" type="image/png">
<link rel="apple-touch-icon" href="/seal-icon.png">
<style>${CHROME_CSS}</style>
</head>
<body>
${TOPBAR}
<div class="wrap">
  <header class="hero">
    <img class="hero-logo" src="/azarasinet-logo.png" alt="Azarasinet ロゴ" width="640" height="124">
    <h1>スクショ投稿</h1>
    <p class="lead">マイクラのスクリーンショットを投稿すると、Azarasinetのライブ配信でスライドショー表示されます。</p>
    <p class="note">表示されるのは新しい順の10枚まで。11枚目が投稿されると、いちばん古いものはアーカイブに移ります（消えません）。</p>
  </header>
  <section aria-label="投稿フォーム">
    <label>画像（必須）</label>
    <input type="file" id="file" accept="image/*">
    <img id="preview" alt="">
    <label>名前（任意）</label>
    <input type="text" id="name" maxlength="30" placeholder="名無しのアザラシ">
    <label>ひとこと（任意）</label>
    <input type="text" id="caption" maxlength="60" placeholder="例：スポーン地点の夕日">
    <br><button id="send">投稿する</button>
    <div id="msg"></div>
  </section>
  <section aria-labelledby="gallery-heading">
    <h2 id="gallery-heading">いまスライドショー中の10枚</h2>
    <div class="grid" id="gallery"></div>
  </section>
  ${FOOTER}
</div>
<script>
let jpegData = null;
const fileEl = document.getElementById('file');
fileEl.addEventListener('change', () => {
  const f = fileEl.files[0];
  if (!f) return;
  const img = new Image();
  img.onload = () => {
    const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    jpegData = canvas.toDataURL('image/jpeg', 0.85);
    const pv = document.getElementById('preview');
    pv.src = jpegData; pv.style.display = 'block';
    URL.revokeObjectURL(img.src);
  };
  img.src = URL.createObjectURL(f);
});
async function loadGallery() {
  const r = await fetch('/api/images');
  const j = await r.json();
  const g = document.getElementById('gallery');
  g.innerHTML = '';
  j.images.forEach((im, i) => {
    const fig = document.createElement('figure');
    const img = document.createElement('img');
    img.src = '/img/' + im.id; img.loading = 'lazy';
    const cap = document.createElement('figcaption');
    cap.textContent = (i + 1) + '. ' + im.name + (im.caption ? '「' + im.caption + '」' : '');
    fig.appendChild(img); fig.appendChild(cap);
    g.appendChild(fig);
  });
  if (!j.images.length) g.textContent = 'まだ投稿がありません';
}
document.getElementById('send').addEventListener('click', async () => {
  const msg = document.getElementById('msg');
  if (!jpegData) { msg.textContent = '画像を選んでください'; return; }
  const btn = document.getElementById('send');
  btn.disabled = true; msg.textContent = '送信中…';
  try {
    const r = await fetch('/api/post', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image: jpegData,
        name: document.getElementById('name').value,
        caption: document.getElementById('caption').value,
        key: '',
      }),
    });
    const j = await r.json();
    if (j.ok) { msg.textContent = '投稿しました！配信に表示されます'; loadGallery(); }
    else msg.textContent = 'エラー: ' + (j.error || '不明');
  } catch (e) { msg.textContent = '送信に失敗しました'; }
  btn.disabled = false;
});
loadGallery();
</script>
</body>
</html>`;

const ADMIN_PAGE = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#112460">
<title>管理 | Azarasinet スクショ投稿</title>
<link rel="icon" href="/favicon.png" type="image/png">
<link rel="apple-touch-icon" href="/seal-icon.png">
<style>${CHROME_CSS}
  .grid { grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr)); }
  .key-row { display: flex; flex-wrap: wrap; gap: 0.8rem; align-items: flex-end; }
  .key-row input[type=password] { width: min(280px, 100%); }
  .key-row button { margin-top: 0; }
  #msg { color: #ff9d9d; }
</style>
</head>
<body>
${TOPBAR}
<div class="wrap">
  <header class="hero">
    <img class="hero-logo" src="/azarasinet-logo.png" alt="Azarasinet ロゴ" width="640" height="124">
    <h1>スクショ投稿 — 管理</h1>
  </header>
  <section aria-label="管理キー">
    <label for="key">管理キー</label>
    <div class="key-row">
      <input type="password" id="key" placeholder="管理キー">
      <button id="load">読み込む</button>
    </div>
    <div id="msg"></div>
  </section>
  <section class="wide" aria-labelledby="list-heading">
    <h2 id="list-heading">投稿一覧（スライド表示中・新しい順）</h2>
    <div class="grid" id="list"></div>
  </section>
  <section class="wide" aria-labelledby="archive-heading">
    <h2 id="archive-heading">アーカイブ（スライドから外れた投稿）</h2>
    <div class="grid" id="archive"></div>
  </section>
  ${FOOTER}
</div>
<script>
const key = () => document.getElementById('key').value;
function card(im, archived) {
  const fig = document.createElement('figure');
  const img = document.createElement('img');
  img.src = '/img/' + im.id; img.loading = 'lazy';
  const cap = document.createElement('figcaption');
  cap.textContent = im.name + (im.caption ? '「' + im.caption + '」' : '') + ' / ' + new Date(im.at).toLocaleString('ja-JP');
  fig.appendChild(img); fig.appendChild(cap);
  if (archived) {
    const rb = document.createElement('button');
    rb.textContent = 'スライドに戻す';
    rb.addEventListener('click', async () => {
      const rr = await fetch('/api/admin/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: key(), id: im.id }),
      });
      const jj = await rr.json();
      if (jj.ok) loadList(); else alert('戻せませんでした');
    });
    fig.appendChild(rb);
  }
  const btn = document.createElement('button');
  btn.className = 'del'; btn.textContent = archived ? '完全に削除' : '削除';
  btn.style.marginLeft = archived ? '6px' : '0';
  btn.addEventListener('click', async () => {
    if (!confirm('この投稿を完全に削除しますか？')) return;
    const rr = await fetch('/api/admin/del', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: key(), id: im.id }),
    });
    const jj = await rr.json();
    if (jj.ok) loadList(); else alert('削除に失敗しました');
  });
  fig.appendChild(btn);
  return fig;
}
async function loadList() {
  const msg = document.getElementById('msg');
  const r = await fetch('/api/admin/images?key=' + encodeURIComponent(key()));
  if (!r.ok) { msg.textContent = 'キーが違います'; return; }
  msg.textContent = '';
  const j = await r.json();
  const g = document.getElementById('list');
  g.innerHTML = '';
  j.images.forEach((im) => g.appendChild(card(im, false)));
  if (!j.images.length) g.textContent = '投稿がありません';
  const ra = await fetch('/api/admin/archive?key=' + encodeURIComponent(key()));
  const ja = await ra.json();
  const ga = document.getElementById('archive');
  ga.innerHTML = '';
  (ja.images || []).forEach((im) => ga.appendChild(card(im, true)));
  if (!ja.images || !ja.images.length) ga.textContent = 'アーカイブは空です';
}
document.getElementById('load').addEventListener('click', loadList);
</script>
</body>
</html>`;

server.listen(PORT, () => console.log('listening on ' + PORT));
