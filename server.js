// nexacloud-vless: my own VLESS node on a NexaCloud free container.
// Deploy trigger 2026-12-13: re-run after NexaCloud returned 503 on image upload.
// Node shell: serves the subscription + a plain homepage, forwards WS/XHTTP
// to a local sing-box (downloaded at runtime), restarts it if it dies.
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const https = require('https');

const UUID = (process.env.UUID || '').trim();
const PORT = parseInt(process.env.PORT || '3000', 10);
const SB_BIN = path.join(__dirname, 'sb', 'sing-box');
const SB_URL = 'https://amd64.ssss.nyc.mn/sb';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const WS_PORT = 10000;
const XHTTP_PORT = 10001;
const WS_PATH = '/' + UUID;
const XHTTP_PATH = '/' + UUID + '-xhttp';
const EARLY_DATA = 2048;

if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(UUID)) {
  console.error('UUID env var must be a valid UUID');
  process.exit(1);
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const req = https.get(url, { headers: { 'User-Agent': UA } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        return download(res.headers.location, dest).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        file.close();
        return reject(new Error('download http ' + res.statusCode));
      }
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
    });
    req.setTimeout(60000, () => req.destroy(new Error('download timeout')));
    req.on('error', (e) => { try { fs.unlinkSync(dest); } catch (_) {} reject(e); });
  });
}

async function ensureSingBox() {
  if (fs.existsSync(SB_BIN)) return;
  fs.mkdirSync(path.dirname(SB_BIN), { recursive: true });
  const tmp = SB_BIN + '.downloading';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log('[sb] downloading sing-box, attempt', attempt);
      await download(SB_URL, tmp);
      fs.renameSync(tmp, SB_BIN);
      fs.chmodSync(SB_BIN, 0o755);
      console.log('[sb] downloaded');
      return;
    } catch (e) {
      console.warn('[sb] download failed:', e.message);
      await new Promise((r) => setTimeout(r, 5000 * attempt));
    }
  }
  throw new Error('sing-box download failed after 3 attempts');
}

function writeConfig() {
  const cfg = {
    log: { level: 'warn' },
    inbounds: [
      {
        type: 'vless', tag: 'vless-ws', listen: '127.0.0.1', listen_port: WS_PORT,
        users: [{ uuid: UUID }],
        transport: { type: 'ws', path: WS_PATH, max_early_data: EARLY_DATA, early_data_header_name: 'Sec-WebSocket-Protocol' },
      },
      {
        type: 'vless', tag: 'vless-xhttp', listen: '127.0.0.1', listen_port: XHTTP_PORT,
        users: [{ uuid: UUID }],
        transport: { type: 'xhttp', path: XHTTP_PATH, mode: 'packet-up' },
      },
    ],
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
  const file = path.join(os.tmpdir(), 'nexa-sb-config.json');
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

let sbProc = null;
let restartDelay = 1000;
function startSingBox(configFile) {
  sbProc = spawn(SB_BIN, ['run', '-c', configFile], { stdio: ['ignore', 'inherit', 'inherit'] });
  console.log('[sb] started, pid', sbProc.pid);
  let restarting = false;
  const restart = (why) => {
    if (restarting) return;
    restarting = true;
    console.warn('[sb]', why, 'restarting in', restartDelay, 'ms');
    setTimeout(() => startSingBox(configFile), restartDelay);
    restartDelay = Math.min(restartDelay * 2, 30000);
  };
  sbProc.on('error', (e) => restart('spawn failed: ' + e.message));
  sbProc.on('exit', (code, signal) => restart(`exited (code=${code} signal=${signal})`));
  setTimeout(() => { restartDelay = 1000; }, 60000);
}

// Preferred entry points (same pool as the rest of the stack).
const PREFERRED = [
  '64.83.54.237:35604', 'cf.090227.xyz', 'cu.cloudflare.182682.xyz',
  'ct.cloudflare.182682.xyz', 'cm.cloudflare.182682.xyz', 'cloudflare.182682.xyz',
  'cu.cf.090227.xyz', 'ct.cf.090227.xyz', 'bestcf.030101.xyz', 'cf.877774.xyz',
  'saas.sin.fan',
];

function buildNodes(host) {
  const nodes = [
    { name: 'NexaCloud-XHTTP', server: host, port: 443, transport: 'xhttp' },
    { name: 'NexaCloud-WS', server: host, port: 443, transport: 'ws' },
  ];
  PREFERRED.forEach((entry, i) => {
    const m = entry.match(/^(.+?)(?::(\d+))?$/);
    if (m) nodes.push({ name: `NexaCloud-优选${i + 1}`, server: m[1], port: Number(m[2] || 443), transport: 'xhttp' });
  });
  return nodes;
}

function vlessLink(node, host) {
  const params = new URLSearchParams({
    encryption: 'none', security: 'tls', sni: host, fp: 'chrome',
    type: node.transport, host,
    path: node.transport === 'xhttp' ? XHTTP_PATH : `${WS_PATH}?ed=${EARLY_DATA}`,
    ...(node.transport === 'xhttp' ? { mode: 'packet-up' } : {}),
  });
  const server = net.isIPv6(node.server) ? `[${node.server}]` : node.server;
  return `vless://${UUID}@${server}:${node.port}?${params.toString()}#${encodeURIComponent(node.name)}`;
}

function clashYaml(nodes, host) {
  const proxies = nodes.map((n) => {
    const base = `  - {name: "${n.name}", type: vless, server: ${n.server}, port: ${n.port}, uuid: ${UUID}, udp: true, tls: true, servername: ${host}, client-fingerprint: chrome, network: ${n.transport}`;
    const opts = n.transport === 'xhttp'
      ? `, xhttp-opts: {path: "${XHTTP_PATH}", mode: packet-up}}`
      : `, ws-opts: {path: "${WS_PATH}", headers: {Host: ${host}}, max-early-data: ${EARLY_DATA}, early-data-header-name: Sec-WebSocket-Protocol}}`;
    return base + opts;
  }).join('\n');
  const names = nodes.map((n) => `"${n.name}"`).join(', ');
  return `mixed-port: 7890
mode: rule
log-level: info
proxies:
${proxies}
proxy-groups:
  - {name: 节点选择, type: select, proxies: [自动选择, ${names}]}
  - {name: 自动选择, type: url-test, url: "https://www.gstatic.com/generate_204", interval: 300, tolerance: 50, proxies: [${names}]}
rules:
  - MATCH,节点选择
`;
}

const HOME_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>阿远的笔记本</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#faf8f2;color:#44403a;display:grid;place-items:center;min-height:100vh}
main{max-width:520px;padding:40px 28px}h1{font-size:26px;margin:0 0 12px}p{line-height:1.9;color:#78716c}</style></head>
<body><main><h1>阿远的笔记本</h1><p>随手记一些东西。页面还在慢慢搭，想到什么写什么。</p></main></body></html>`;

const server = http.createServer((req, res) => {
  const host = (req.headers.host || 'localhost').split(':')[0];
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (url.pathname === `/${UUID}/sub`) {
    const nodes = buildNodes(host);
    const target = (url.searchParams.get('target') || '').toLowerCase();
    if (target === 'clash' || target === 'clashmeta' || target === 'mihomo') {
      res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(clashYaml(nodes, host));
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'profile-update-interval': '6' });
    return res.end(Buffer.from(nodes.map((n) => vlessLink(n, host)).join('\n')).toString('base64'));
  }
  if (url.pathname === `/${UUID}`) {
    const base = `https://${host}/${UUID}/sub`;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end([
      '订阅链接:',
      base, '',
      'Clash 订阅:',
      `${base}?target=clash`, '',
      `订阅里共 ${buildNodes(host).length} 个节点。`,
    ].join('\n'));
  }
  if (url.pathname.startsWith(XHTTP_PATH)) {
    const upstream = http.request({
      host: '127.0.0.1', port: XHTTP_PORT, method: req.method, path: req.url,
      headers: { ...req.headers, host: req.headers.host },
    }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HOME_PAGE);
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== WS_PATH) return socket.destroy();
  socket.setNoDelay(true);
  const upstream = net.connect(WS_PORT, '127.0.0.1', () => {
    upstream.setNoDelay(true);
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

// Listen first so the platform health check passes immediately; sing-box
// downloads and starts in the background (retrying forever if needed).
server.listen(PORT, '0.0.0.0', () => console.log(`[http] listening on ${PORT}`));
process.on('SIGTERM', () => { if (sbProc) sbProc.kill('SIGTERM'); process.exit(0); });
(async function bootstrapSingBox() {
  for (;;) {
    try {
      await ensureSingBox();
      startSingBox(writeConfig());
      return;
    } catch (e) {
      console.warn('[sb] bootstrap failed, retrying in 60s:', e.message);
      await new Promise((r) => setTimeout(r, 60000));
    }
  }
})();
