const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const PORT = process.env.PORT || 3000;
const PANEL_PASSWORD = process.env.PANEL_PASSWORD;
const AGENT_SECRET = process.env.AGENT_SECRET;

if (!PANEL_PASSWORD || !AGENT_SECRET) {
  console.error('Set PANEL_PASSWORD and AGENT_SECRET environment variables.');
  process.exit(1);
}

app.use(express.json({ limit: '16kb' }));
app.use(express.static('public'));

let agent = null;
let agentOnline = false;
let serverState = 'unknown';
let players = { online: 0, max: 0, names: [] };
let recentLogs = [];
const sessions = new Map();

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function sendAgent(payload) {
  if (!agent || agent.readyState !== WebSocket.OPEN) return false;
  agent.send(JSON.stringify(payload));
  return true;
}
function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !sessions.has(token)) return res.status(401).json({ error: 'Please log in again.' });
  next();
}
function broadcast(data) {
  const msg = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.role === 'panel') client.send(msg);
  }
}

app.post('/api/login', (req, res) => {
  if (!safeEqual(req.body && req.body.password, PANEL_PASSWORD)) {
    return res.status(401).json({ error: 'Incorrect password.' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + 12 * 60 * 60 * 1000);
  res.json({ token });
});
app.get('/api/status', requireAuth, (req, res) => {
  res.json({ agentOnline, serverState, players, logs: recentLogs.slice(-150) });
});
app.post('/api/action', requireAuth, (req, res) => {
  const action = req.body && req.body.action;
  if (!['start', 'stop', 'restart'].includes(action)) return res.status(400).json({ error: 'Invalid action.' });
  if (!agentOnline) return res.status(503).json({ error: 'Termux agent is offline.' });
  if (!sendAgent({ type: 'action', action })) return res.status(503).json({ error: 'Agent connection unavailable.' });
  res.json({ ok: true });
});
app.post('/api/command', requireAuth, (req, res) => {
  const command = String((req.body && req.body.command) || '').trim();
  if (!command || command.length > 160 || /[\r\n\0]/.test(command)) {
    return res.status(400).json({ error: 'Enter one Minecraft command (max 160 characters).' });
  }
  if (!agentOnline) return res.status(503).json({ error: 'Termux agent is offline.' });
  sendAgent({ type: 'command', command });
  res.json({ ok: true });
});
app.post('/api/cracked', requireAuth, (req, res) => {
  if (!agentOnline) return res.status(503).json({ error: 'Termux agent is offline.' });
  sendAgent({ type: 'cracked', enabled: Boolean(req.body && req.body.enabled) });
  res.json({ ok: true, note: 'Setting queued. The server will restart if it is running.' });
});
app.post('/api/whitelist', requireAuth, (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  const action = req.body && req.body.action;
  if (!/^[A-Za-z0-9_]{3,16}$/.test(name) || !['add', 'remove'].includes(action)) {
    return res.status(400).json({ error: 'Use a valid Minecraft username and add/remove.' });
  }
  if (!agentOnline) return res.status(503).json({ error: 'Termux agent is offline.' });
  sendAgent({ type: 'command', command: `whitelist ${action} ${name}` });
  res.json({ ok: true });
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/agent' && safeEqual(url.searchParams.get('secret'), AGENT_SECRET)) {
    wss.handleUpgrade(req, socket, head, ws => { ws.role = 'agent'; wss.emit('connection', ws, req); });
    return;
  }
  if (url.pathname === '/panel') {
    const token = url.searchParams.get('token');
    const expiry = sessions.get(token);
    if (expiry && expiry > Date.now()) {
      wss.handleUpgrade(req, socket, head, ws => { ws.role = 'panel'; wss.emit('connection', ws, req); });
      return;
    }
  }
  socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
  socket.destroy();
});

wss.on('connection', (ws) => {
  if (ws.role === 'agent') {
    if (agent && agent.readyState === WebSocket.OPEN) agent.close();
    agent = ws;
    agentOnline = true;
    broadcast({ type: 'status', agentOnline, serverState, players });
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'status') {
        serverState = msg.serverState || serverState;
        players = msg.players || players;
        broadcast({ type: 'status', agentOnline, serverState, players });
      } else if (msg.type === 'log') {
        const line = String(msg.line || '').slice(0, 500);
        recentLogs.push(line);
        if (recentLogs.length > 300) recentLogs = recentLogs.slice(-300);
        broadcast({ type: 'log', line });
      } else if (msg.type === 'notice') {
        broadcast({ type: 'notice', message: String(msg.message || '').slice(0, 300) });
      }
    });
    ws.on('close', () => {
      if (agent === ws) {
        agent = null;
        agentOnline = false;
        serverState = 'unknown';
        broadcast({ type: 'status', agentOnline, serverState, players });
      }
    });
  } else {
    ws.send(JSON.stringify({ type: 'status', agentOnline, serverState, players }));
    recentLogs.slice(-150).forEach(line => ws.send(JSON.stringify({ type: 'log', line })));
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [token, expiry] of sessions) if (expiry < now) sessions.delete(token);
}, 60_000);

server.listen(PORT, '0.0.0.0', () => console.log(`Panel listening on ${PORT}`));
