require('dotenv').config();
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PANEL_URL = process.env.PANEL_URL;
const SECRET = process.env.AGENT_SECRET;
const SERVER_DIR = process.env.SERVER_DIR || path.join(process.env.HOME, 'minecraft-server');
const JAVA_BIN = process.env.JAVA_BIN || 'java';
if (!PANEL_URL || !SECRET) { console.error('Set PANEL_URL and AGENT_SECRET in .env'); process.exit(1); }
if (!fs.existsSync(path.join(SERVER_DIR, 'server.jar'))) { console.error('server.jar not found in '+SERVER_DIR); process.exit(1); }

let ws, minecraft = null, state = 'stopped', buffer = '';
let reconnectTimer;
const propsPath = path.join(SERVER_DIR, 'server.properties');

function send(data) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); }
function status() { send({type:'status',serverState:state,players:{online:0,max:0,names:[]}}); }
function log(line) { send({type:'log',line:String(line).slice(0,500)}); }

function startServer() {
  if (minecraft && !minecraft.killed) { send({type:'notice',message:'Server process is already running.'}); return; }
  state='starting'; status();
  minecraft = spawn(JAVA_BIN, ['-jar','server.jar','nogui'], {cwd:SERVER_DIR, stdio:['pipe','pipe','pipe']});
  minecraft.stdout.on('data', data => parseOutput(data));
  minecraft.stderr.on('data', data => data.toString().split(/\r?\n/).filter(Boolean).forEach(line=>log('[stderr] '+line)));
  minecraft.on('error', err => { state='stopped'; log('Could not start Java: '+err.message); status(); });
  minecraft.on('close', code => { state='stopped'; log('Minecraft process exited with code '+code); status(); minecraft=null; });
  log('Starting Minecraft server…'); status();
}
function parseOutput(data) {
  const text=data.toString(); buffer += text;
  const lines=buffer.split(/\r?\n/); buffer=lines.pop() || '';
  for (const line of lines) {
    log(line);
    if (/Done \(/.test(line)) state='online';
    if (/Stopping the server|Stopping server/.test(line)) state='stopping';
    const match=line.match(/There are (\d+) of a max of (\d+) players online/);
    if (match) send({type:'status',serverState:state,players:{online:Number(match[1]),max:Number(match[2]),names:[]}});
  }
  status();
}
function command(value) {
  if (!minecraft || !minecraft.stdin || minecraft.killed) { send({type:'notice',message:'Minecraft server is not running.'}); return; }
  minecraft.stdin.write(value + '\n');
}
function stopServer() {
  if (!minecraft || minecraft.killed) { state='stopped'; status(); return; }
  state='stopping'; status(); command('stop');
}
function restartServer() {
  if (minecraft && !minecraft.killed) {
    const child=minecraft;
    child.once('close', () => setTimeout(startServer, 1500));
    stopServer();
  } else startServer();
}
function setCracked(enabled) {
  try {
    let content=fs.readFileSync(propsPath,'utf8');
    if (/^online-mode=/m.test(content)) content=content.replace(/^online-mode=.*$/m,'online-mode='+(!enabled));
    else content += '\nonline-mode='+(!enabled)+'\n';
    fs.writeFileSync(propsPath,content);
    send({type:'notice',message:'server.properties updated: online-mode='+(!enabled)+'. Restarting server if needed.'});
    if (minecraft && !minecraft.killed) restartServer();
  } catch (err) { send({type:'notice',message:'Could not update server.properties: '+err.message}); }
}
function connect() {
  const base=new URL(PANEL_URL);
  base.protocol=base.protocol==='https:'?'wss:':'ws:';
  base.pathname='/agent'; base.search=''; base.searchParams.set('secret',SECRET);
  ws=new WebSocket(base.toString());
  ws.on('open',()=>{log('Connected to Render panel.');status()});
  ws.on('message',raw=>{
    let msg; try{msg=JSON.parse(raw.toString())}catch{return}
    if(msg.type==='action'){
      if(msg.action==='start')startServer();
      if(msg.action==='stop')stopServer();
      if(msg.action==='restart')restartServer();
    } else if(msg.type==='command') command(String(msg.command||'').trim());
    else if(msg.type==='cracked') setCracked(Boolean(msg.enabled));
  });
  ws.on('close',()=>{console.log('Panel disconnected; reconnecting in 5 seconds.');clearTimeout(reconnectTimer);reconnectTimer=setTimeout(connect,5000)});
  ws.on('error',err=>console.log('Connection error: '+err.message));
}
console.log('Nishu Termux agent starting. Server directory: '+SERVER_DIR);
connect();
