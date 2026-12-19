import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, unlink, readdir } from 'node:fs/promises';
import { scryptSync, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import ssh2 from 'ssh2';
import { io } from 'socket.io-client';
import { NodeClient } from '../build/server/node-client.js';
import { NodeDocker } from '../build/agent/docker.js';
import { ServerFiles } from '../build/agent/files.js';
import { SftpAccountRegistry, startSftpServer } from '../build/agent/sftp.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'padock-security-'));
const password = 'padock-regression-password';
const salt = '0123456789abcdef0123456789abcdef';
const credentials = { salt, passwordHash: scryptSync(password, salt, 64).toString('hex') };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const withTimeout = (promise, label) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timeout: ' + label)), 8000); })]).finally(() => clearTimeout(timer));
};
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; }

try {
  await checkFiles();
  await checkUploads();
  await checkPortRollback();
  await checkSftpRevocation();
  await checkPanel();
  console.log('Security regression passed: 2FA, job permissions, paths, SFTP revocation, binary uploads, allocations, port rollback and clean restore.');
} finally {
  assert(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
  await rm(root, { recursive: true, force: true });
}

async function checkFiles() {
  const servers = path.join(root, 'servers');
  const directory = path.join(servers, 'abcd1234');
  const outside = path.join(root, 'outside');
  const backups = path.join(root, 'backups');
  await mkdir(directory, { recursive: true }); await mkdir(outside);
  await writeFile(path.join(outside, 'private.txt'), 'outside');
  const bridge = path.join(directory, 'bridge');
  await symlink(outside, bridge, process.platform === 'win32' ? 'junction' : 'dir');
  const files = new ServerFiles(servers, backups);
  for (const operation of [
    () => files.list('abcd1234', 'bridge'),
    () => files.read('abcd1234', 'bridge/private.txt'),
    () => files.readBuffer('abcd1234', 'bridge/private.txt'),
    () => files.write('abcd1234', 'bridge/private.txt', 'changed'),
    () => files.writeBuffer('abcd1234', 'bridge/private.txt', Buffer.from('changed')),
    () => files.remove('abcd1234', 'bridge/private.txt'),
    () => files.move('abcd1234', 'bridge/private.txt', 'stolen.txt'),
  ]) await assert.rejects(operation, /liens symboliques/);
  assert.equal(await readFile(path.join(outside, 'private.txt'), 'utf8'), 'outside');
  const linkedBackup = await files.createBackup('abcd1234', 'contains-link');
  await assert.rejects(() => files.restoreBackup('abcd1234', linkedBackup.id), /lien non autorisé/);
  await unlink(bridge);
  if (process.platform !== 'win32') {
    await symlink(path.join(outside, 'private.txt'), path.join(directory, 'leaf.txt'));
    await assert.rejects(() => files.write('abcd1234', 'leaf.txt', 'changed'), /liens symboliques/);
    await assert.rejects(() => files.writeBuffer('abcd1234', 'leaf.txt', Buffer.from('changed')), /liens symboliques/);
    await unlink(path.join(directory, 'leaf.txt'));
  }
  await files.write('abcd1234', 'world/level.dat', 'original world');
  const backup = await files.createBackup('abcd1234', 'clean');
  await files.write('abcd1234', 'world/level.dat', 'modified world');
  await files.write('abcd1234', 'plugins/added.jar', 'extra plugin');
  await files.restoreBackup('abcd1234', backup.id);
  assert.equal(await files.read('abcd1234', 'world/level.dat'), 'original world');
  await assert.rejects(() => readFile(path.join(directory, 'plugins', 'added.jar')), { code: 'ENOENT' });
  await writeFile(path.join(backups, 'abcd1234', 'broken.tar.gz'), 'not an archive');
  await assert.rejects(() => files.restoreBackup('abcd1234', 'broken.tar.gz'));
  assert.equal(await files.read('abcd1234', 'world/level.dat'), 'original world');
  assert.deepEqual((await readdir(servers)).filter((name) => name.startsWith('.padock-restore-')), []);
}

async function checkUploads() {
  const agent = Fastify();
  agent.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  const expected = Buffer.from([0x50, 0x4b, 0, 255, 128, 13, 10]);
  agent.put('/v1/servers/abcd1234/files/upload', async (request) => {
    assert.equal(request.headers['content-type'], 'application/octet-stream');
    assert.deepEqual(request.body, expected);
    return { ok: true };
  });
  await agent.listen({ host: '127.0.0.1', port: 0 });
  try {
    const client = new NodeClient({ url: 'http://127.0.0.1:' + agent.server.address().port, token: 'test-only' });
    assert.deepEqual(await client.uploadFile({ id: 'abcd1234' }, 'server.jar', expected), { ok: true });
  } finally { await agent.close(); }
}

async function checkPortRollback() {
  const docker = new NodeDocker(root);
  const original = { Config: { Labels: {}, Env: [], ExposedPorts: { '25565/tcp': {} } }, HostConfig: { PortBindings: { '25565/tcp': [{ HostPort: '30000' }] } } };
  docker.container = async () => ({ inspect: async () => structuredClone(original), remove: async () => {} });
  const attempts = [];
  docker.recreate = async (info) => { attempts.push(structuredClone(info)); if (attempts.length === 1) throw new Error('simulated recreation failure'); };
  await assert.rejects(() => docker.updatePorts('abcd1234', [{ internalPort: 8123, protocol: 'tcp', hostPort: 39000 }]), /simulated/);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].Config.ExposedPorts, original.Config.ExposedPorts);
  assert.deepEqual(attempts[1].HostConfig.PortBindings, original.HostConfig.PortBindings);
}

async function checkSftpRevocation() {
  const servers = path.join(root, 'sftp-servers'); await mkdir(path.join(servers, 'abcd1234', 'plugins'), { recursive: true });
  const registry = new SftpAccountRegistry(path.join(root, 'accounts.json')); await registry.load();
  const account = { id: 'aaaaaaaa', serverId: 'abcd1234', username: 'reviewer', ...credentials, paths: ['.'], readOnly: false, enabled: true };
  const server = await startSftpServer({ host: '127.0.0.1', port: 0, serversDir: servers, accounts: registry, hostKeyPath: path.join(root, 'hostkey'), log: () => {} });
  try {
    for (const change of [
      () => registry.remove(account.id),
      () => registry.upsert({ ...account, enabled: false }),
      () => registry.upsert({ ...account, readOnly: true }),
      () => registry.upsert({ ...account, paths: ['plugins'] }),
      () => registry.upsert({ ...account, passwordHash: scryptSync('changed-password', salt, 64).toString('hex') }),
      () => registry.removeServer(account.serverId),
    ]) {
      await registry.upsert(account);
      const connection = new ssh2.Client(); connection.on('error', () => {});
      try {
        connection.connect({ host: '127.0.0.1', port: server.address().port, username: account.username, password });
        await withTimeout(once(connection, 'ready'), 'SFTP ready');
        const channel = await new Promise((resolve, reject) => connection.sftp((error, sftp) => error ? reject(error) : resolve(sftp)));
        await new Promise((resolve, reject) => channel.writeFile('/before.txt', 'ok', (error) => error ? reject(error) : resolve()));
        await registry.upsert(account); // Identical startup synchronization must not close sessions.
        await new Promise((resolve, reject) => channel.stat('/before.txt', (error) => error ? reject(error) : resolve()));
        const closed = new Promise((resolve) => connection.once('close', resolve));
        await change();
        await withTimeout(closed, 'SFTP revocation');
      } finally { connection.end(); }
    }
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

async function checkPanel() {
  const calls = [];
  const agent = createServer(async (request, response) => {
    for await (const _chunk of request) {}
    calls.push(request.url);
    let result = { ok: true };
    if (request.url.endsWith('/statuses')) result = { abcd1234: { status: 'stopped' } };
    else if (request.url.endsWith('/metrics')) result = {};
    else if (request.url.endsWith('/status')) result = { status: 'stopped' };
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result));
  });
  const agentPort = await listen(agent);
  const holder = createServer(); const port = await listen(holder); await new Promise((resolve) => holder.close(resolve));
  const dataDir = path.join(root, 'panel'); await mkdir(dataDir);
  const now = new Date().toISOString();
  const state = {
    users: [
      { id: 'a11d0001', username: 'admin', role: 'admin', ...credentials, twoFactorEnabled: true, twoFactorSecret: 'JBSWY3DPEHPK3PXP', recoveryCodeHashes: [createHash('sha256').update('AAAAAA-BBBBBB').digest('hex')], createdAt: now },
      { id: 'a11d0002', username: 'viewer', role: 'user', permissions: [], ...credentials, createdAt: now },
    ],
    nodes: [{ id: 'local001', name: 'Test', url: 'http://127.0.0.1:' + agentPort, token: 'test-node-token-0123456789abcdef', createdAt: now }],
    servers: [{ id: 'abcd1234', name: 'Test', ownerId: 'a11d0001', nodeId: 'local001', allocationId: 'alloc001', port: 30000, software: 'PAPER', version: 'LATEST', memoryMb: 2048, createdAt: now }],
    allocations: [{ id: 'alloc001', nodeId: 'local001', ip: '0.0.0.0', port: 30000, serverId: 'abcd1234' }],
    serverAccess: [{ userId: 'a11d0002', serverId: 'abcd1234', permissions: ['console.read'] }],
    jobs: [{ id: 'bbbbbbbb', kind: 'backup.restore', status: 'failed', serverId: 'abcd1234', nodeId: 'local001', userId: 'a11d0001', payload: { backupId: 'old.tar.gz' }, attempts: 1, maxAttempts: 1, createdAt: now, updatedAt: now }],
  };
  await writeFile(path.join(dataDir, 'panel.json'), JSON.stringify(state));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PADOCK_|PANELMC_|DATABASE_URL|CURSEFORGE_API_KEY)/.test(key)));
  Object.assign(env, { NODE_ENV: 'production', PADOCK_HOST: '127.0.0.1', PADOCK_PORT: String(port), PADOCK_DATA_DIR: dataDir, PADOCK_PUBLIC_URL: 'http://127.0.0.1:' + port, PADOCK_JWT_SECRET: 'regression-only-jwt-0123456789abcdef', PADOCK_GATEWAY_ENABLED: 'false' });
  let panel;
  const base = 'http://127.0.0.1:' + port;
  const call = async (route, { method = 'GET', body, cookie, bearer } = {}) => {
    const response = await fetch(base + route, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  async function start() {
    panel = spawn(process.execPath, [path.resolve('build/server/index.js')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let logs = ''; panel.stdout.on('data', (data) => logs += data); panel.stderr.on('data', (data) => logs += data);
    for (let i = 0; i < 100; i++) { if (panel.exitCode !== null) throw new Error(logs); try { if ((await fetch(base + '/api/health')).ok) return; } catch {} await pause(100); }
    throw new Error(logs);
  }
  async function stop() { if (panel?.exitCode === null) { const exited = once(panel, 'exit'); panel.kill(); await exited; } }
  try {
    await start();
    const challenged = await call('/api/auth/login', { method: 'POST', body: { username: 'admin', password } });
    assert.equal(challenged.status, 202);
    const challenge = challenged.body.challenge;
    for (const auth of [{ cookie: 'padock_session=' + challenge }, { bearer: challenge }]) {
      assert.equal((await call('/api/users', auth)).status, 401);
      assert.equal((await call('/api/auth/api-keys', { ...auth, method: 'POST', body: { name: 'Forbidden' } })).status, 401);
    }
    const deniedSocket = io(base, { autoConnect: false, reconnection: false, transports: ['websocket'], extraHeaders: { Cookie: 'padock_session=' + challenge } });
    try {
      const denied = new Promise((resolve, reject) => { deniedSocket.once('connect_error', resolve); deniedSocket.once('connect', () => reject(new Error('2FA challenge accepted by socket'))); });
      deniedSocket.connect(); await withTimeout(denied, 'socket challenge rejection');
    } finally { deniedSocket.disconnect(); }
    const verified = await call('/api/auth/2fa/login', { method: 'POST', body: { challenge, code: 'AAAAAA-BBBBBB' } });
    assert.equal(verified.status, 200);
    const cookie = verified.cookie;
    assert.equal((await call('/api/users', { cookie })).status, 200);
    const allowedSocket = io(base, { autoConnect: false, reconnection: false, transports: ['websocket'], extraHeaders: { Cookie: cookie } });
    try { const connected = new Promise((resolve, reject) => { allowedSocket.once('connect', resolve); allowedSocket.once('connect_error', reject); }); allowedSocket.connect(); await withTimeout(connected, 'authenticated socket'); }
    finally { allowedSocket.disconnect(); }
    const key = await call('/api/auth/api-keys', { method: 'POST', cookie, body: { name: 'Allowed' } });
    assert.equal(key.status, 201);
    assert.equal((await call('/api/users', { bearer: key.body.secret })).status, 200);
    assert.deepEqual((await call('/api/nodes/local001/allocations', { cookie })).body.map((a) => a.port), [30000]);
    const viewer = await call('/api/auth/login', { method: 'POST', body: { username: 'viewer', password } });
    assert.equal(viewer.status, 200);
    assert.equal((await call('/api/jobs', { cookie: viewer.cookie })).status, 200);
    for (const route of ['/api/servers/abcd1234/backups/old.tar.gz/restore', '/api/jobs/bbbbbbbb/retry']) {
      assert.equal((await call(route, { method: 'POST', cookie: viewer.cookie })).status, 403);
    }
    assert.equal((await call('/api/jobs/bbbbbbbb', { method: 'DELETE', cookie: viewer.cookie })).status, 403);
    assert(!calls.some((url) => url.includes('/old.tar.gz/restore')));
    assert.equal((await call('/api/jobs/bbbbbbbb/retry', { method: 'POST', cookie })).status, 200);
    for (let i = 0; i < 60; i++) {
      const jobs = await call('/api/jobs', { cookie });
      if (jobs.body.find((job) => job.id === 'bbbbbbbb')?.status === 'completed') break;
      await pause(100);
    }
    assert(calls.some((url) => url.includes('/old.tar.gz/restore')));
    await stop(); await start();
    assert.deepEqual((await call('/api/nodes/local001/allocations', { cookie })).body.map((a) => a.port), [30000]);
  } finally { await stop(); await new Promise((resolve) => agent.close(resolve)); }
}
