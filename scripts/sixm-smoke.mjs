import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeDocker } from '../build/agent/docker.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'padock-sixm-'));
const input = {
  id: 'ade01234', name: 'Mon serveur', platform: 'sixm', software: 'SIXM', version: 'sixm.win',
  memoryMb: 2048, cpuPercent: 200, diskMb: 5120, port: 31234,
  ports: [{ name: 'SixM', internalPort: 31234, hostPort: 31234, protocol: 'tcp', allocationId: '0123abcd' }],
};
try {
  delete process.env.PADOCK_HOST_SERVERS_DIR;
  delete process.env.PANELMC_HOST_SERVERS_DIR;
  const node = new NodeDocker(root);
  let current;
  let stdin = '';
  node.docker.getImage = () => ({ inspect: async () => ({}) });
  node.docker.createContainer = async (config) => {
    current = { ...config, id: 'test' };
    return current;
  };
  node.docker.getContainer = () => ({
    inspect: async () => ({ Name: '/padock-' + input.id, Config: current, HostConfig: current.HostConfig, State: { Running: false } }),
    attach: async () => ({ write: (text) => { stdin += text; }, end: () => {} }),
    remove: async () => { current = undefined; },
  });
  const dir = path.join(root, input.id);
  await node.create(input);
  assert.equal(await node.platform(input.id), 'sixm');
  assert.equal(current.Cmd.at(-1), input.name);
  assert.equal(current.Cmd.at(-2), '31234');
  assert.match(current.Cmd[0], /sha256sum -c/);
  assert.deepEqual(current.HostConfig.Binds, [dir + ':/data']);
  assert.deepEqual(current.HostConfig.PortBindings, { '31234/tcp': [{ HostPort: '31234' }] });
  await node.command(input.id, 'players');
  assert.equal(stdin, 'players\n');
  await writeFile(path.join(dir, 'sentinel'), 'preserved');
  await node.updateResources(input.id, { memoryMb: 3072, cpuPercent: 150, diskMb: 5120 });
  assert.equal(current.User, '1000:1000');
  assert.equal(current.StopSignal, 'SIGINT');
  assert.equal(current.HostConfig.Memory, 3072 * 1024 ** 2);
  assert.deepEqual(current.HostConfig.CapDrop, ['ALL']);
  assert.equal(current.Env.some((item) => item.includes('MEMORY=')), false);
  await node.repair(input);
  assert.equal(await readFile(path.join(dir, 'sentinel'), 'utf8'), 'preserved');
  assert.equal(current.Labels['padock.platform'], 'sixm');
  console.log('SixM: Docker options, console, resources and repair passed (mock Docker).');

  const faster = { ...input, platform: 'fastermp', software: 'FASTERMP', version: 'p11.200',
    ports: [{ ...input.ports[0], name: 'FasterMP', protocol: 'udp' }] };
  await node.create(faster);
  assert.equal(await node.platform(input.id), 'fastermp');
  assert.equal(current.Image, 'ghcr.io/traidy2222/fastermp-server:p11.200');
  assert.equal(current.Entrypoint, undefined);
  assert.deepEqual(current.HostConfig.PortBindings, { '31234/udp': [{ HostPort: '31234' }] });
  assert.ok(current.Cmd.includes('0.0.0.0:31234'));
  assert.ok(current.Cmd.includes('friends'));
  await writeFile(path.join(dir, 'sixm-server'), 'local build');
  await node.repair({ ...faster, version: 'p11.200-local' });
  assert.deepEqual(current.Entrypoint, ['/usr/bin/tini']);
  assert.equal(current.Cmd[1], '/data/sixm-server');
  assert.equal(await readFile(path.join(dir, 'sixm-server'), 'utf8'), 'local build');
  const item = { Id: 'abcdef', Names: ['/padock-' + input.id], Labels: { ...current.Labels, 'padock.fastermp-import': 'p11.200' } };
  node.docker.listContainers = async () => [item];
  assert.deepEqual(await node.fastermpImports(), [{ id: input.id, name: input.name, port: 31234, memoryMb: 2048, cpuPercent: 200, diskMb: 5120 }]);
  current.HostConfig.Binds = ['/home:/data'];
  assert.deepEqual(await node.fastermpImports(), []);
  console.log('FasterMP: UDP, custom binary, repair and import path validation passed.');
} finally {
  await rm(root, { recursive: true, force: true });
}
