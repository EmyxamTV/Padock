import assert from 'node:assert/strict';
import { minecraftOptimization } from '../build/server/minecraft-optimization.js';
import { NodeDocker } from '../build/agent/docker.js';

const server = { software: 'PAPER', version: '1.21.1', memoryMb: 8192, cpuPercent: 400 };
assert.deepEqual(minecraftOptimization(server, 'balanced'), { profile: 'balanced', viewDistance: 8, simulationDistance: 6 });
for (const software of ['FABRIC', 'FORGE', 'NEOFORGE']) {
  assert.deepEqual(minecraftOptimization({ ...server, software }, 'balanced'), { profile: 'balanced', viewDistance: 6, simulationDistance: 4 });
}
assert.deepEqual(minecraftOptimization({ ...server, cpuPercent: 100 }, 'balanced'), { profile: 'balanced', viewDistance: 6, simulationDistance: 4 });
assert.deepEqual(minecraftOptimization(server, 'low-load'), { profile: 'low-load', viewDistance: 5, simulationDistance: 4 });
assert.deepEqual(minecraftOptimization(server, 'manual'), { profile: 'manual' });
assert.deepEqual(minecraftOptimization({ ...server, software: 'CUSTOM' }, 'balanced'), { profile: 'manual' });
assert.deepEqual(minecraftOptimization({ ...server, software: 'STEAMCMD' }, 'balanced'), { profile: 'manual' });
for (const version of ['1.12.2', '1.17.1', 'unknown', 'CUSTOM']) assert.equal(minecraftOptimization({ ...server, version }, 'balanced').simulationDistance, undefined);
for (const version of ['1.18', '1.18.2', '1.21.1', '26.1', 'LATEST']) assert.equal(minecraftOptimization({ ...server, version }, 'balanced').simulationDistance, 6);

const docker = new NodeDocker('unused');
let removed = 0;
let creations = [];
let info = { Name: '/padock-aabbccdd', State: { Running: false }, Config: { Env: ['EULA=TRUE', 'CUSTOM_CONFIG=keep', 'VIEW_DISTANCE=12', 'SIMULATION_DISTANCE=10'], Labels: { 'padock.platform': 'minecraft' } }, HostConfig: {} };
docker.container = async () => ({ inspect: async () => structuredClone(info), remove: async () => { removed++; } });
docker.recreate = async (_info, env, labels) => { creations.push({ env, labels }); };
await docker.configureOptimization('aabbccdd', minecraftOptimization(server, 'balanced'));
assert.deepEqual(creations[0].env, ['EULA=TRUE', 'CUSTOM_CONFIG=keep', 'VIEW_DISTANCE=8', 'SIMULATION_DISTANCE=6']);
assert.equal(creations[0].labels['padock.optimization-profile'], 'balanced');
assert.equal(removed, 1);
creations = [];
await docker.configureOptimization('aabbccdd', { profile: 'manual' });
assert.deepEqual(creations[0].env, ['EULA=TRUE', 'CUSTOM_CONFIG=keep']);
assert.equal(creations[0].labels['padock.optimization-profile'], 'manual');
info.State.Running = true;
await assert.rejects(docker.configureOptimization('aabbccdd', { profile: 'balanced', viewDistance: 8 }), /Arrêtez/);
assert.equal(removed, 2);
info.State.Running = false;
info.Config.Env.push('SKIP_SERVER_PROPERTIES=true');
await assert.rejects(docker.configureOptimization('aabbccdd', { profile: 'balanced', viewDistance: 8 }), /désactive/);
assert.equal(removed, 2);
info.Config.Env.pop();
info.Config.Labels['padock.platform'] = 'steamcmd';
await assert.rejects(docker.configureOptimization('aabbccdd', { profile: 'balanced', viewDistance: 8 }), /Minecraft/);
info.Config.Labels['padock.platform'] = 'minecraft';
creations = [];
docker.recreate = async (_info, env, labels) => { creations.push({ env, labels }); if (creations.length === 1) throw new Error('simulated failure'); };
await assert.rejects(docker.configureOptimization('aabbccdd', { profile: 'balanced', viewDistance: 8 }), /simulated failure/);
assert.deepEqual(creations[1].env, info.Config.Env);
assert.deepEqual(creations[1].labels, info.Config.Labels);
console.log('Minecraft optimization passed: profiles, mod loaders, version compatibility, manual mode, stopped-server guard, custom configuration and rollback.');
