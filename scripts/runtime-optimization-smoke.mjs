import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { scryptSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WorkloadGate } from '../build/server/workload-gate.js';
import { SampleCache } from '../build/agent/sample-cache.js';
import { NodeDocker } from '../build/agent/docker.js';
import { steamGames } from '../build/server/steam-games.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'padock-runtime-'));
let panel;
let agent;
let releaseInstall;
try {
  const gate = new WorkloadGate(2);
  assert.equal(gate.acquire('a', ['node-a']), true);
  assert.equal(gate.acquire('a', ['node-b']), false);
  assert.equal(gate.acquire('b', ['node-a']), false);
  assert.equal(gate.acquire('transfer', ['node-b', 'node-a']), false);
  assert.equal(gate.acquire('c', ['node-b']), true);
  assert.equal(gate.acquire('d', ['node-c']), false);
  gate.release('a'); gate.release('c');
  assert.equal(gate.acquire('transfer', ['node-a', 'node-b']), true);
  assert.equal(gate.acquire('b', ['node-b']), false);

  const cache = new SampleCache(15);
  let reads = 0;
  const read = async () => { reads++; await delay(5); return reads; };
  assert.deepEqual(await Promise.all(Array.from({ length: 50 }, () => cache.get('server', read))), Array(50).fill(1));
  await cache.get('server', read); assert.equal(reads, 1);
  await delay(25); await cache.get('server', read); assert.equal(reads, 2);
  cache.delete('server'); await cache.get('server', read); assert.equal(reads, 3);
  await assert.rejects(cache.get('failure', async () => { throw new Error('offline'); }), /offline/);
  assert.equal(await cache.get('failure', async () => 'recovered'), 'recovered');
  let finish;
  const stale = cache.get('invalidate', () => new Promise((resolve) => { finish = resolve; }));
  await Promise.resolve(); cache.delete('invalidate');
  assert.equal(await cache.get('invalidate', async () => 'fresh'), 'fresh');
  finish('stale'); await stale;
  assert.equal(await cache.get('invalidate', async () => 'unexpected'), 'fresh');

  const docker = new NodeDocker(root);
  docker.ensureImage = async () => {};
  const configs = [];
  docker.docker.createContainer = async (config) => {
    configs.push(config);
    return { id: 'container', start: async () => {}, wait: async () => ({ StatusCode: 0 }), remove: async () => {} };
  };
  const input = { id: 'aabbccdd', name: 'Test', platform: 'minecraft', software: 'PAPER', version: 'LATEST', memoryMb: 4096, cpuPercent: 200, diskMb: 10240, port: 30000, ports: [] };
  await docker.create({ ...input, optimization: { profile: 'balanced', viewDistance: 8, simulationDistance: 6 } });
  assert.ok(configs[0].Env.includes('VIEW_DISTANCE=8'));
  assert.ok(configs[0].Env.includes('SIMULATION_DISTANCE=6'));
  await docker.create({ ...input, id: 'aabbccee', platform: 'steamcmd', software: 'STEAMCMD', ports: [{ internalPort: 28015, hostPort: 30001, protocol: 'udp', name: 'Game', allocationId: '11223344' }], steam: { presetId: 'rust', gameName: 'Rust', appId: 258550, startupCommand: './RustDedicated -batchmode' } });
  assert.equal(configs.length, 3);
  for (const config of configs) {
    assert.deepEqual(config.HostConfig.LogConfig, { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } });
    assert.equal(config.HostConfig.Memory, 4096 * 1024 ** 2);
    assert.equal(config.HostConfig.MemorySwap, config.HostConfig.Memory);
    assert.equal(config.HostConfig.NanoCpus, 2_000_000_000);
  }
  assert.ok(steamGames.every((game) => game.recommendedCpuPercent >= 200));
  let statCalls = 0;
  const stops = [];
  docker.container = async () => ({
    stats: async () => {
      statCalls++; await delay(5);
      return { cpu_stats: { cpu_usage: { total_usage: 20 }, system_cpu_usage: 100, online_cpus: 2 }, precpu_stats: { cpu_usage: { total_usage: 10 }, system_cpu_usage: 50 }, memory_stats: { usage: 1024, limit: 4096, stats: { inactive_file: 128 } }, networks: {} };
    },
    stop: async (options) => stops.push(options), restart: async (options) => stops.push(options),
  });
  const samples = await Promise.all(Array.from({ length: 40 }, () => docker.stats('aabbccdd')));
  assert.equal(statCalls, 1); assert.equal(samples[0].memoryBytes, 896);
  await docker.action('aabbccdd', 'stop'); await docker.stats('aabbccdd');
  assert.equal(statCalls, 2);
  await docker.action('aabbccdd', 'restart');
  assert.deepEqual(stops, [{ t: 60 }, { t: 60 }]);

  // Real panel requests: simultaneous creations cannot oversubscribe a node,
  // and queued installations on one node do not block another node.
  let activeA = 0;
  let maxActiveA = 0;
  let startedA = 0;
  let completedB = false;
  const installed = new Set();
  const optimizationSettings = new Map();
  let forceRunning = false;
  let propertiesWrites = 0;
  const hold = new Promise((resolve) => { releaseInstall = resolve; });
  const token = 'padock-runtime-node-token-0123456789';
  agent = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/v1/health') return response.end(JSON.stringify({ ok: true, docker: true, memory: { total: 32 * 1024 ** 3, free: 16 * 1024 ** 3 }, cpu: { cores: 8, load: [0, 0, 0] } }));
    if (request.url === '/v1/servers' && request.method === 'POST') {
      if (body.name.startsWith('Node A')) {
        startedA++; activeA++; maxActiveA = Math.max(maxActiveA, activeA);
        await hold;
        activeA--;
      } else completedB = true;
      installed.add(body.id);
      optimizationSettings.set(body.id, body.optimization ?? { profile: 'manual' });
      response.statusCode = 201; return response.end(JSON.stringify({ dockerId: body.id }));
    }
    const optimizationMatch = request.url.match(/^\/v1\/servers\/([^/]+)\/optimization$/);
    if (optimizationMatch) {
      const id = optimizationMatch[1];
      if (request.method === 'PUT') { optimizationSettings.set(id, body); return response.end('{"ok":true}'); }
      const settings = optimizationSettings.get(id) ?? { profile: 'manual' };
      return response.end(JSON.stringify({ profile: settings.profile, ...(settings.viewDistance ? { viewDistance: String(settings.viewDistance) } : {}), ...(settings.simulationDistance ? { simulationDistance: String(settings.simulationDistance) } : {}) }));
    }
    if (request.url.includes('/files/content')) {
      if (request.method === 'PUT') { propertiesWrites++; return response.end('{"ok":true}'); }
      return response.end(JSON.stringify({ content: 'motd=Test\nview-distance=10\nsimulation-distance=10\n' }));
    }
    if (request.url.endsWith('/crash-policy')) return response.end('{}');
    const match = request.url.match(/^\/v1\/servers\/([^/]+)\/status$/);
    if (match) return response.end(JSON.stringify({ status: installed.has(match[1]) ? forceRunning ? 'running' : 'stopped' : 'missing' }));
    if (request.url.endsWith('/statuses')) return response.end(JSON.stringify(Object.fromEntries(body.ids.map((id) => [id, { status: installed.has(id) ? 'stopped' : 'missing' }]))));
    if (request.url.endsWith('/metrics')) return response.end('{}');
    response.statusCode = 404; response.end('{}');
  });
  await new Promise((resolve) => agent.listen(0, '127.0.0.1', resolve));
  const now = new Date().toISOString();
  const salt = '0123456789abcdef0123456789abcdef';
  const password = 'runtime-test-password';
  const nodes = ['node-a', 'node-b'].map((id) => ({ id, name: id, location: 'Test', url: `http://127.0.0.1:${agent.address().port}`, token, maxMemoryMb: 4096, maxDiskMb: 4096, maintenance: false, createdAt: now }));
  await writeFile(path.join(root, 'panel.json'), JSON.stringify({
    users: [{ id: 'a11d0001', username: 'admin', email: 'admin@padock.local', role: 'admin', permissions: [], salt, passwordHash: scryptSync(password, salt, 64).toString('hex'), createdAt: now }],
    nodes, servers: [], allocations: nodes.flatMap((node, index) => Array.from({ length: 5 }, (_, i) => ({ id: `alloc-${index}-${i}`, nodeId: node.id, ip: '0.0.0.0', port: 30000 + index * 10 + i }))),
  }));
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  panel = spawn(process.execPath, ['build/server/index.js'], { cwd: path.resolve('.'), env: { ...process.env, DATABASE_URL: '', NODE_ENV: 'production', PADOCK_HOST: '127.0.0.1', PADOCK_PORT: String(port), PADOCK_DATA_DIR: root, PADOCK_PUBLIC_URL: `http://127.0.0.1:${port}`, PADOCK_JWT_SECRET: 'runtime-jwt-secret-012345678901234', PADOCK_ENCRYPTION_KEY: 'runtime-encryption-key-01234567890', PADOCK_GATEWAY_ENABLED: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; panel.stdout.on('data', (chunk) => { logs += chunk; }); panel.stderr.on('data', (chunk) => { logs += chunk; });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => { if (panel.exitCode !== null) throw new Error(logs); try { return (await fetch(`${url}/api/health`)).ok; } catch { return false; } });
  const login = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) });
  assert.equal(login.status, 200);
  const headers = { 'Content-Type': 'application/json', Cookie: login.headers.get('set-cookie').split(';')[0] };
  const create = (name, nodeId, extra = {}) => fetch(`${url}/api/servers`, { method: 'POST', headers, body: JSON.stringify({ name, nodeId, software: 'PAPER', version: 'LATEST', memoryMb: 2048, cpuPercent: 200, diskMb: 2048, optimizationProfile: 'balanced', ...extra }) });
  const attempts = await Promise.all([1, 2, 3].map((i) => create(`Node A ${i}`, 'node-a')));
  assert.deepEqual(attempts.map((response) => response.status).sort(), [202, 202, 409]);
  await waitFor(() => startedA === 1);
  assert.equal((await create('Node B 1', 'node-b')).status, 202);
  await waitFor(() => completedB);
  await delay(2200); assert.equal(startedA, 1, 'Second installer must remain queued while the first is running');
  assert.equal((await create('Node B disk overflow', 'node-b', { diskMb: 3072 })).status, 409);
  releaseInstall();
  await waitFor(async () => {
    const jobs = await (await fetch(`${url}/api/jobs`, { headers })).json();
    return jobs.length === 3 && jobs.every((job) => job.status === 'completed');
  });
  assert.equal(startedA, 2); assert.equal(maxActiveA, 1);
  const serverId = [...installed][0];
  assert.deepEqual(optimizationSettings.get(serverId), { profile: 'balanced', viewDistance: 6, simulationDistance: 4 });
  const optimizationUrl = `${url}/api/servers/${serverId}/optimization`;
  assert.equal((await fetch(optimizationUrl)).status, 401);
  const preview = await (await fetch(optimizationUrl, { headers })).json();
  assert.equal(preview.current.viewDistance, '6');
  assert.equal(preview.lowLoad.viewDistance, 5);
  forceRunning = true;
  assert.equal((await fetch(optimizationUrl, { method: 'PUT', headers, body: JSON.stringify({ profile: 'low-load' }) })).status, 409);
  forceRunning = false;
  assert.equal((await fetch(optimizationUrl, { method: 'PUT', headers, body: JSON.stringify({ profile: 'low-load' }) })).status, 200);
  assert.equal(optimizationSettings.get(serverId).viewDistance, 5);
  const propertiesUrl = `${url}/api/servers/${serverId}/properties`;
  const properties = await (await fetch(propertiesUrl, { headers })).json();
  assert.equal(properties.values['view-distance'], '5');
  assert.equal((await fetch(propertiesUrl, { method: 'PUT', headers, body: JSON.stringify({ values: { 'view-distance': '12' } }) })).status, 409);
  assert.equal(propertiesWrites, 0);
  assert.equal((await fetch(propertiesUrl, { method: 'PUT', headers, body: JSON.stringify({ values: { motd: 'Keep other settings editable' } }) })).status, 200);
  assert.equal((await fetch(optimizationUrl, { method: 'PUT', headers, body: JSON.stringify({ profile: 'manual' }) })).status, 200);
  assert.equal((await fetch(propertiesUrl, { method: 'PUT', headers, body: JSON.stringify({ values: { 'view-distance': '12' } }) })).status, 200);
  assert.equal(propertiesWrites, 2);
  console.log('Minecraft profile API passed: creation, preview, stopped-server requirement, property ownership and manual mode.');
  console.log('Runtime optimization passed: creation quotas, serialized installs, node fairness, shared samples, failure recovery, bounded logs/resources and graceful stop.');
  if (process.env.PADOCK_TEST_UI === 'true') {
    console.log(`UI preview: ${url} — admin / ${password}. Send any input to clean up.`);
    await Promise.race([once(process.stdin, 'data'), new Promise((resolve) => setTimeout(resolve, 5 * 60_000).unref())]);
    process.stdin.pause();
  }
} finally {
  releaseInstall?.();
  if (panel && panel.exitCode === null) { const closed = once(panel, 'exit'); panel.kill(); await closed; }
  if (agent) { agent.closeAllConnections(); await new Promise((resolve) => agent.close(resolve)); }
  await rm(root, { recursive: true, force: true });
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await delay(100); }
  throw new Error('Timed out waiting for runtime test');
}
