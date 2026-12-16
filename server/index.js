/* Nue para Claude: servidor MCP por stdio, sin dependencias (corre con el Node que trae la app de Claude).
 * Va igual en la extensión de la app de Claude (.mcpb) y en el plugin del directorio (tools/gen-native.js arma los dos).
 * Habla las dos épocas de MCP: la vigente (2026-07-28: server/discover y versión en cada pedido, en params._meta) y la
 * anterior (initialize). Las herramientas salen de tools.json (defs/claude.json) y cada una se la pide a la app de Nue
 * por su puente local (native/plugin/NueClaude.h): el puerto y la llave están en claude.json, en la carpeta de datos de
 * Nue. Se conecta en cuanto arranca y vuelve a intentarlo cada pocos segundos, así la pestaña Claude de Nue sabe que la
 * app de Claude está abierta. Por stdout solo van mensajes MCP; los avisos van a stderr. */
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const HERE = path.join(__dirname, '..');
const DEFS = JSON.parse(fs.readFileSync(path.join(HERE, 'tools.json'), 'utf8'));
const MODERN = '2026-07-28', LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DATA = process.env.NUE_DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'Nue');
const NOT_OPEN = 'Nue Studio is not open. Open Nue Studio on this Mac and try again.';
const OFF = 'Claude is disconnected in Nue Studio. To use it again, click Connect in the Claude tab of Nue Studio.';
const RETRY_MS = 3000;
const CACHE = { ttlMs: 300000, cacheScope: 'private' };   // MCP 2026-07-28 (SEP-2549): obligatorios en tools/list y server/discover; la lista no cambia mientras corre
const SERVER = { name: DEFS.server.name, title: DEFS.server.title, version: DEFS.version };
/* Lo que cambia el efecto lleva además el pedido del jugador (defs/claude.json › request): la pestaña Claude de Nue agrupa por él. */
const withRequest = (schema, ro) => (ro ? schema : Object.assign({}, schema, { properties: Object.assign({}, schema.properties, DEFS.request.properties) }));
const TOOLS = DEFS.tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema: withRequest(inputSchema, annotations.readOnlyHint), annotations }));

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const result = (id, r) => send({ jsonrpc: '2.0', id, result: Object.assign({ resultType: 'complete' }, r, { _meta: { 'io.modelcontextprotocol/serverInfo': SERVER } }) });
const error = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: data ? { code, message, data } : { code, message } });

/* El puente con la app: una conexión, una orden por línea; cada respuesta trae el id de su orden. */
let link = null, opening = null, seq = 1;
const waiting = new Map();
function open() {
  return new Promise((resolve, reject) => {
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(path.join(DATA, 'claude.json'), 'utf8')); } catch (e) { reject(new Error(NOT_OPEN)); return; }
    if (cfg.off) { reject(new Error(OFF)); return; }   // Disconnect en la pestaña Claude de Nue
    const socket = net.createConnection({ host: '127.0.0.1', port: cfg.port });
    let text = '';
    socket.setEncoding('utf8');
    socket.setTimeout(2000);   // solo para conectarse: después la línea puede quedarse callada
    socket.on('timeout', () => socket.destroy(new Error(NOT_OPEN)));
    socket.on('connect', () => { socket.setTimeout(0); link = { socket, token: cfg.token }; resolve(link); });
    socket.on('data', (chunk) => {
      text += chunk;
      for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n')) {
        const line = text.slice(0, nl); text = text.slice(nl + 1);
        let msg; try { msg = JSON.parse(line); } catch (e) { continue; }
        const done = waiting.get(msg.id); if (done) { waiting.delete(msg.id); done(msg); }
      }
    });
    socket.on('error', () => { if (!link) reject(new Error(NOT_OPEN)); });
    socket.on('close', () => { link = null; for (const done of waiting.values()) done({ ok: false, error: NOT_OPEN }); waiting.clear(); });
  });
}
const connect = () => link ? Promise.resolve(link) : opening || (opening = open().finally(() => { opening = null; }));
async function ask(tool, args) {
  try {
    const l = await connect(), id = seq++;
    return await new Promise((resolve) => { waiting.set(id, resolve); l.socket.write(JSON.stringify({ token: l.token, id, tool, args }) + '\n'); });
  } catch (e) { return { ok: false, error: e.message }; }
}

async function handle(msg) {
  const { id, method } = msg, params = msg.params || {}, meta = params._meta || {};
  if (id === undefined || id === null) return;   // avisos (notifications/initialized…): no llevan respuesta
  const version = meta['io.modelcontextprotocol/protocolVersion'];
  if (version && version !== MODERN && !LEGACY.includes(version)) return error(id, -32022, 'Unsupported protocol version', { supported: [MODERN, ...LEGACY], requested: version });
  switch (method) {
    case 'initialize': return send({ jsonrpc: '2.0', id, result: { protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0],
      capabilities: { tools: {} }, serverInfo: SERVER, instructions: DEFS.server.instructions } });
    case 'server/discover': return result(id, { supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, instructions: DEFS.server.instructions, ...CACHE });
    case 'ping': return result(id, {});
    case 'tools/list': return result(id, { tools: TOOLS, ...CACHE });
    case 'tools/call': {
      if (!TOOLS.some((t) => t.name === params.name)) return error(id, -32602, `Unknown tool: ${params.name}`);
      const r = await ask(params.name, params.arguments || {});
      const plain = r.ok && r.result && typeof r.result === 'object' && !Array.isArray(r.result);
      return result(id, { content: [{ type: 'text', text: r.ok ? JSON.stringify(r.result) : String(r.error) }], ...(plain ? { structuredContent: r.result } : {}), isError: !r.ok });
    }
    default: return error(id, -32601, `Method not found: ${method}`);
  }
}

setInterval(() => connect().catch(() => {}), RETRY_MS).unref();
connect().catch(() => {});

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch (e) { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  handle(msg).catch((e) => { process.stderr.write(`nue: ${e.stack || e}\n`); if (msg.id !== undefined) error(msg.id, -32603, 'Internal error'); });
}).on('close', () => process.exit(0));
