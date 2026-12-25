import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { curseForgeConfigured, resolveCurseForgeModpack, searchCurseForge } from '../build/server/curseforge.js';

const key = 'fixture$only/slash';
const file = (id, tag, overrides = {}) => ({
  id, modId: 42, gameVersions: ['1.20.1', tag], releaseType: 1, fileName: 'client.zip',
  fileLength: 9000, isServerPack: false, serverPackFileId: id + 1, ...overrides,
});
const project = (files, overrides = {}) => ({
  id: 42, name: 'Pack', slug: 'pack', summary: 'Test', authors: [], latestFiles: files, ...overrides,
});
const pack = file(10, 'Forge');
const server = file(11, 'Forge', {
  fileName: 'server.zip', isServerPack: true, serverPackFileId: null, parentProjectFileId: 10,
  hashes: [{ algo: 1, value: 'a'.repeat(40) }], downloadUrl: 'https://edge.forgecdn.net/files/server.zip',
});

function mockProvider(handler) {
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.curseforge.com');
    assert.equal(options.headers['x-api-key'], key);
    assert.equal(options.redirect, 'error');
    return handler(url.pathname.slice(3), url.searchParams);
  };
}

async function catalog() {
  const originalFetch = globalThis.fetch;
  try {
    process.env.CURSEFORGE_API_KEY = "''";
    assert.equal(curseForgeConfigured(), false);
    await assert.rejects(searchCurseForge({ software: 'AUTO' }, 'modpack', ''), /CURSEFORGE_API_KEY/);
    process.env.CURSEFORGE_API_KEY = "'" + key + "'";
    const auto = (name = '') => searchCurseForge({ software: 'AUTO' }, 'modpack', name);
    mockProvider((path, params) => {
      if (path === '/mods/search') {
        assert.equal(params.get('classId'), '4471');
        assert.equal(params.get('gameId'), '432');
        assert(!params.has('modLoaderType'));
        assert(!params.has('gameVersion'));
        return Response.json({ data: [
          project([file(10, 'NeoForge')]),
          project([file(20, 'Fabric', { modId: 43 })], { id: 43 }),
          project([file(30, 'Forge', { modId: 44, serverPackFileId: null })], { id: 44 }),
        ] });
      }
      return Response.json({ data: [] });
    });
    assert.deepEqual((await auto()).map(p => [p.software, p.minecraftVersion, p.mainFileId]), [
      ['NEOFORGE', '1.20.1', 10], ['FABRIC', '1.20.1', 20],
    ]);
    assert.deepEqual((await searchCurseForge({ software: 'FABRIC' }, 'modpack', 'pack')).map(p => p.id), [43]);
    mockProvider((path, params) => {
      if (path === '/mods/search') return Response.json({ data: [project([pack, file(20, '', { gameVersions: ['1.20.1'] })], {
        mainFileId: 20, latestFilesIndexes: [{ fileId: 10, gameVersion: '1.20.1', modLoader: 1 }],
      })] });
      assert.equal(params.get('modLoaderType'), '1');
      assert.equal(params.get('gameVersion'), '1.20.1');
      return Response.json({ data: [file(20, '', { gameVersions: ['1.20.1'] }), pack] });
    });
    assert.equal((await auto('pack'))[0].mainFileId, 20);
    mockProvider((path, params) => {
      assert.equal(params.get('modLoaderType'), '1');
      assert.equal(params.get('gameVersion'), '1.20.1');
      return Response.json({ data: path === '/mods/search' ? [project([])] : [file(12, 'Fabric'), pack] });
    });
    const exact = await searchCurseForge({ software: 'FORGE' }, 'modpack', 'pack', '1.20.1');
    assert.equal(exact[0].mainFileId, 10);
    mockProvider((path, params) => {
      if (path === '/mods/search') return Response.json({ data: [project([
        file(22, 'NeoForge', { gameVersions: ['1.21.1', 'NeoForge'] }),
      ], { mainFileId: 22 })] });
      assert(!params.has('gameVersion'));
      return Response.json({ data: [pack] });
    });
    const older = await searchCurseForge({ software: 'FORGE' }, 'modpack', 'pack');
    assert.equal(older[0].minecraftVersion, '1.20.1');
    mockProvider((path) => Response.json({ data: path === '/mods/search' ? [project([], {
      latestFilesIndexes: [{ fileId: 20, gameVersion: '1.20.1', modLoader: 5 }],
    })] : [file(20, '', { gameVersions: ['1.20.1'] }), file(30, 'Quilt')] }));
    assert.deepEqual(await searchCurseForge({ software: 'FORGE' }, 'modpack', 'pack', '1.20.1'), []);
    mockProvider(() => Response.json({ data: [] }));
    assert.deepEqual(await auto('unknown'), []);
    for (const status of [401, 403, 429]) {
      mockProvider(() => new Response(key, { status }));
      await assert.rejects(auto(), (e) => e.statusCode === (status === 429 ? 429 : 503) && !e.message.includes(key));
    }
    const resolve = (id) => resolveCurseForgeModpack({ software: 'FORGE' }, 42, 'pack', '1.20.1', id);
    for (const invalid of [{ isServerPack: false }, { id: 22 }, { modId: 99 }, { parentProjectFileId: 3 }, { fileName: 'client.jar' }]) {
      mockProvider((path) => Response.json({ data: path.endsWith('/files') ? [pack] : { ...server, ...invalid } }));
      await assert.rejects(resolve(10), (e) => e.statusCode === 409);
    }
    mockProvider((path) => Response.json({ data: path.endsWith('/files') ? [file(22, 'Forge'), pack] : server }));
    await assert.rejects(resolve(15), (e) => e.statusCode === 404);
    assert.equal((await resolve(10)).fileId, 11);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// Run the real auth, search, create and queue paths in an isolated panel.
// No external network calls, Docker socket or existing Padock data are used.
async function fixturePanel() {
  let created;
  let backedUp = false;
  mockProvider(async (path, params) => {
    if (path === '/mods/search') return Response.json({ data: [project([pack])] });
    if (path === '/mods/42/files') return Response.json({ data: [file(22, 'Forge'), pack] });
    if (path === '/mods/42/files/11') return Response.json({ data: server });
    return new Response(null, { status: 404 });
  });
  const provider = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.origin !== 'http://127.0.0.1:9') return provider(input, options);
    if (url.pathname.endsWith('/status')) return Response.json({ status: created ? 'stopped' : 'missing' });
    if (url.pathname.endsWith('/runtime')) return Response.json({ minecraftVersion: '1.20.1' });
    if (url.pathname.endsWith('/backups') && options.method === 'POST') backedUp = true;
    if (url.pathname.endsWith('/content/modpack')) process.send({ ...JSON.parse(options.body), backedUp });
    if (url.pathname === '/v1/servers' && options.method === 'POST') {
      created = JSON.parse(options.body);
      process.send(created);
      return Response.json({ dockerId: 'test' });
    }
    return Response.json({ ok: true });
  };
  await import('../build/server/index.js');
}

async function integration() {
  const temp = await mkdtemp(join(tmpdir(), 'padock-curseforge-'));
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PADOCK_|PANELMC_|DATABASE_URL|CURSEFORGE_API_KEY)/.test(k)));
  const child = spawn(process.execPath, [process.argv[1], '--fixture'], {
    env: { ...env, PADOCK_HOST: '127.0.0.1', PADOCK_PORT: String(port), PADOCK_PUBLIC_URL: base, PADOCK_DATA_DIR: temp,
      PADOCK_GATEWAY_ENABLED: 'false', PADOCK_DEFAULT_NODE_URL: 'http://127.0.0.1:9', CURSEFORGE_API_KEY: key,
      NODE_ENV: 'production', PADOCK_NODE_TOKEN: 'only-for-tests-0123456789abcdef', PADOCK_JWT_SECRET: 'only-for-tests-0123456789abcdef' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
  let created;
  child.on('message', data => { created = data; });
  try {
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) throw new Error('Test panel stopped');
      if (await fetch(base + '/api/health').then(r => r.ok, () => false)) break;
      await delay(100);
    }
    const route = base + '/api/curseforge/modpacks?software=AUTO&version=LATEST';
    assert.equal((await fetch(route)).status, 401);
    const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'testadmin', password: 'a-test-password' }) });
    assert.equal(setup.status, 200);
    const headers = { Cookie: setup.headers.get('set-cookie').split(';')[0] };
    const catalog = await (await fetch(route, { headers })).json();
    assert.equal(catalog.projects.length, 1);
    const item = catalog.projects[0];
    assert.equal(item.software, 'FORGE');
    const result = await fetch(base + '/api/servers', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Pack Test', software: item.software, version: item.minecraftVersion,
        memoryMb: 8192, nodeId: 'local001', port: 25565, modpack: { projectId: item.id, slug: item.slug, mainFileId: item.mainFileId } }),
    });
    const body = await result.json();
    assert.equal(result.status, 202, JSON.stringify(body));
    async function completed(id) {
      let job;
      for (let i = 0; i < 50; i++) {
        const jobs = await (await fetch(base + '/api/jobs', { headers })).json();
        job = jobs.find(j => j.id === id);
        if (job?.status === 'completed' || job?.error) break;
        await delay(80);
      }
      assert.equal(job?.status, 'completed', job?.error);
    }
    await completed(body.job.id);
    assert.equal(created.software, 'FORGE');
    assert.equal(created.version, '1.20.1');
    assert.equal(created.serverPack.fileId, 11);
    assert.equal(created.serverPack.mainFileId, 10);
    assert.equal(created.serverPack.filename, 'server.zip');
    assert.equal(created.serverPack.url, server.downloadUrl);
    assert(!JSON.stringify(created).includes(key));
    const content = base + '/api/servers/' + body.id + '/content/';
    const listing = await (await fetch(content + 'search?kind=modpack', { headers })).json();
    assert.equal(listing.projects[0].mainFileId, 10);
    const install = await fetch(content + 'install', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'modpack', projectId: item.id, slug: item.slug, mainFileId: item.mainFileId }),
    });
    const update = await install.json();
    assert.equal(install.status, 202, JSON.stringify(update));
    await completed(update.job.id);
    assert.equal(created.backedUp, true);
    assert.equal(created.serverPack.fileId, 11);
    assert.equal(created.version, '1.20.1');
  } finally {
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv.includes('--fixture')) {
  await fixturePanel();
} else {
  await catalog();
  await integration();
  console.log('CurseForge: catalog, filters, errors, official ZIP, server creation and update OK');
}
