const http = require('http');

const PORT = process.env.PORT || 3000;
const UPSTASH_URL = (process.env.UPSTASH_URL || '').replace(/\/$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_TOKEN || '';
const POST_KEY = process.env.POST_KEY || '';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const MAX_SLIDES = 10;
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
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }

    if (url.pathname === '/api/images' && req.method === 'GET') {
      const index = await getIndex();
      const out = [];
      for (const id of index) {
        const meta = await redis(['GET', `azarasi-slides-meta:${id}`]);
        if (meta) out.push(JSON.parse(meta));
      }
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
      for (const old of removed) {
        await redis(['DEL', `azarasi-slides-img:${old}`]);
        await redis(['DEL', `azarasi-slides-meta:${old}`]);
      }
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
      const index = await getIndex();
      const out = [];
      for (const id of index) {
        const meta = await redis(['GET', `azarasi-slides-meta:${id}`]);
        if (meta) out.push(JSON.parse(meta));
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ images: out }));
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

const PAGE = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>スクショ投稿 | Azarasinet</title>
<link rel="icon" href="/favicon.png">
<style>
  body { font-family: sans-serif; background: #f6f8fa; color: #1f2328; margin: 0; }
  header { background: #16324f; color: #fff; padding: 14px 18px; font-weight: bold; }
  header small { display: block; font-weight: normal; opacity: .8; font-size: 12px; letter-spacing: 2px; }
  main { max-width: 640px; margin: 0 auto; padding: 18px; }
  .card { background: #fff; border: 1px solid #d0d7de; border-radius: 8px; padding: 16px; margin-bottom: 18px; }
  label { display: block; font-size: 13px; color: #57606a; margin: 10px 0 4px; }
  input[type=text], input[type=password] { width: 100%; box-sizing: border-box; padding: 9px; border: 1px solid #d0d7de; border-radius: 6px; font-size: 15px; }
  input[type=file] { font-size: 15px; }
  button { background: #16324f; color: #fff; border: 0; border-radius: 6px; padding: 11px 22px; font-size: 15px; margin-top: 14px; cursor: pointer; }
  button:disabled { opacity: .5; }
  #preview { max-width: 100%; border-radius: 6px; margin-top: 10px; display: none; }
  #msg { margin-top: 10px; font-size: 14px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .grid figure { margin: 0; }
  .grid img { width: 100%; border-radius: 6px; border: 1px solid #d0d7de; }
  .grid figcaption { font-size: 12px; color: #57606a; margin-top: 3px; word-break: break-all; }
  .note { font-size: 12px; color: #57606a; }
</style>
</head>
<body>
<header>Azarasinet スクショ投稿<small>AZARASINET</small></header>
<main>
  <div class="card">
    <div>マイクラのスクリーンショットを投稿すると、Azarasinetのライブ配信でスライドショー表示されます。</div>
    <p class="note">表示されるのは新しい順の10枚まで。11枚目が投稿されると、いちばん古いものから消えていきます。</p>
    <label>画像（必須）</label>
    <input type="file" id="file" accept="image/*">
    <img id="preview" alt="">
    <label>名前（任意）</label>
    <input type="text" id="name" maxlength="30" placeholder="名無しのアザラシ">
    <label>ひとこと（任意）</label>
    <input type="text" id="caption" maxlength="60" placeholder="例：スポーン地点の夕日">
    <br><button id="send">投稿する</button>
    <div id="msg"></div>
  </div>
  <div class="card">
    <div style="font-weight:bold; margin-bottom:10px;">いまスライドショー中の10枚</div>
    <div class="grid" id="gallery"></div>
  </div>
</main>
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
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>管理 | Azarasinet スクショ投稿</title>
<style>
  body { font-family: sans-serif; background: #f6f8fa; color: #1f2328; margin: 0; }
  header { background: #16324f; color: #fff; padding: 14px 20px; font-weight: bold; }
  main { max-width: 880px; margin: 20px auto; padding: 0 16px; }
  .card { background: #fff; border: 1px solid #d0d7de; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
  input[type=password] { padding: 8px; border: 1px solid #d0d7de; border-radius: 6px; width: 240px; }
  button { background: #16324f; color: #fff; border: 0; padding: 9px 18px; border-radius: 6px; cursor: pointer; }
  button.del { background: #b62324; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
  figure { margin: 0; }
  figure img { width: 100%; border-radius: 6px; border: 1px solid #d0d7de; }
  figcaption { font-size: 12px; color: #57606a; margin: 4px 0 6px; word-break: break-all; }
</style>
</head>
<body>
<header>Azarasinet スクショ投稿 — 管理</header>
<main>
  <div class="card">
    <label>管理キー</label><br>
    <input type="password" id="key" placeholder="管理キー">
    <button id="load">読み込む</button>
    <div id="msg" style="margin-top:8px; color:#b62324;"></div>
  </div>
  <div class="card">
    <div style="font-weight:bold; margin-bottom:10px;">投稿一覧（新しい順）</div>
    <div class="grid" id="list"></div>
  </div>
</main>
<script>
const key = () => document.getElementById('key').value;
async function loadList() {
  const msg = document.getElementById('msg');
  const r = await fetch('/api/admin/images?key=' + encodeURIComponent(key()));
  if (!r.ok) { msg.textContent = 'キーが違います'; return; }
  msg.textContent = '';
  const j = await r.json();
  const g = document.getElementById('list');
  g.innerHTML = '';
  j.images.forEach((im) => {
    const fig = document.createElement('figure');
    const img = document.createElement('img');
    img.src = '/img/' + im.id; img.loading = 'lazy';
    const cap = document.createElement('figcaption');
    cap.textContent = im.name + (im.caption ? '「' + im.caption + '」' : '') + ' / ' + new Date(im.at).toLocaleString('ja-JP');
    const btn = document.createElement('button');
    btn.className = 'del'; btn.textContent = '削除';
    btn.addEventListener('click', async () => {
      if (!confirm('この投稿を削除しますか？')) return;
      const rr = await fetch('/api/admin/del', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: key(), id: im.id }),
      });
      const jj = await rr.json();
      if (jj.ok) loadList(); else alert('削除に失敗しました');
    });
    fig.appendChild(img); fig.appendChild(cap); fig.appendChild(btn);
    g.appendChild(fig);
  });
  if (!j.images.length) g.textContent = '投稿がありません';
}
document.getElementById('load').addEventListener('click', loadList);
</script>
</body>
</html>`;

server.listen(PORT, () => console.log('listening on ' + PORT));
