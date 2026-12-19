import { chown, lstat, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import Docker from 'dockerode';
import { padockEnv } from './config.js';
import { sixmRuntime } from './sixm.js';
import { SampleCache } from './sample-cache.js';
import * as tar from 'tar';

const IMAGE = padockEnv('MINECRAFT_IMAGE') ?? 'itzg/minecraft-server:java25';
const STEAMCMD_IMAGE = padockEnv('STEAMCMD_IMAGE') ?? 'steamcmd/steamcmd:ubuntu-22';
const BO3_MOON_PRESET = 'bo3-zombies-moon';
const BO3_T7X_URL = 'https://master.bo3.eu/t7x/t7x.exe';
const BO3_CONFIG_URL = 'https://github.com/Dss0/t7-server-config/archive/refs/heads/main.tar.gz';
const BO3_MOON_FILES = ['en_zm_patch.ff', 'en_zm_common.ff', 'zm_patch.ff', 'zm_common.fd', 'zm_common.ff', 'zm_levelcommon.ff', 'en_zm_moon.ff', 'en_zm_moon_patch.ff', 'zm_moon.ff', 'zm_moon_patch.ff'];
const GATEWAY_ENABLED = padockEnv('GATEWAY_ENABLED') === 'true';
const GATEWAY_BACKEND_BIND = padockEnv('GATEWAY_BACKEND_BIND')?.trim() || '127.0.0.1';
export const MINECRAFT_INTERNAL_PORT = 25565;

interface DockerServerPort {
  name: string;
  internalPort: number;
  hostPort: number;
  protocol: 'tcp' | 'udp';
  allocationId: string;
}

interface DockerServerInput {
  optimization?: { profile: 'manual' | 'balanced' | 'low-load'; viewDistance?: number; simulationDistance?: number };
  id: string;
  name: string;
  platform: 'minecraft' | 'steamcmd' | 'sixm' | 'fastermp';
  software: string;
  version: string;
  memoryMb: number;
  cpuPercent: number;
  diskMb: number;
  port: number;
  ports: DockerServerPort[];
  steam?: {
    presetId: string;
    gameName: string;
    appId: number;
    startupCommand: string;
  };
}

export type ServerStatus = 'running' | 'stopped' | 'missing' | 'starting';
export interface ServerState {
  status: ServerStatus;
  health?: string;
  exitCode?: number;
  oomKilled?: boolean;
  restartCount?: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface ServerMetrics {
  status: ServerStatus;
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  networkRxBytes: number;
  networkTxBytes: number;
  diskBytes: number;
  playersOnline?: number;
  playersMax?: number;
}

export interface NetworkCounterSample { rxBytes: number; txBytes: number; measuredAt: number }

export class NodeDocker {
  readonly docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? (process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock') });
  private readonly imageReady = new Map<string, Promise<void>>();
  private readonly diskUsageCache = new SampleCache<number>(60_000);
  private readonly statsCache = new SampleCache<Omit<ServerMetrics, 'status' | 'diskBytes'>>(2_000);
  private readonly networkCounters = new Map<string, NetworkCounterSample>();

  constructor(private dataDir: string) {}

  async health() {
    await this.docker.ping();
  }

  async create(input: DockerServerInput, serverPack?: { relativePath: string; projectId: number; fileId: number; filename: string }) {
    const serverDir = path.join(this.dataDir, input.id);
    await mkdir(serverDir, { recursive: true });
    if (input.platform === 'sixm' || input.platform === 'fastermp') return this.createStandaloneServer(input, serverDir);
    if (input.platform === 'steamcmd') return await this.createSteamServer(input, serverDir);
    const genericPack = serverPack ? containerPackPath(serverPack.relativePath) : undefined;
    await this.ensureImage(IMAGE);
    const env = [
      'EULA=TRUE', `TYPE=${input.software}`, `VERSION=${input.version}`, ...javaMemoryEnvironment(input.memoryMb),
      'ENABLE_RCON=true', 'ONLINE_MODE=true', 'USE_AIKAR_FLAGS=true',
      ...optimizationEnvironment(input.optimization),
    ];
    if (input.software === 'CUSTOM') env.push('CUSTOM_SERVER=/data/server.jar');
    if (genericPack) env.push(`GENERIC_PACK=${genericPack}`, 'USE_MODPACK_START_SCRIPT=true');
    const labels: Record<string, string> = { 'padock.managed': 'true', 'padock.platform': 'minecraft', 'padock.server-id': input.id, 'padock.server-name': input.name, 'padock.memory-mb': String(input.memoryMb), 'padock.disk-mb': String(input.diskMb), 'padock.cpu-percent': String(input.cpuPercent) };
    if (serverPack) {
      labels['padock.modpack-provider'] = 'curseforge';
      labels['padock.modpack-mode'] = 'server-pack';
      labels['padock.modpack-project-id'] = String(serverPack.projectId);
      labels['padock.modpack-file-id'] = String(serverPack.fileId);
      labels['padock.modpack-filename'] = serverPack.filename;
    }
    if (input.optimization) labels['padock.optimization-profile'] = input.optimization.profile;
    const ports = input.ports.length ? input.ports : [{ name: 'Minecraft', internalPort: MINECRAFT_INTERNAL_PORT, hostPort: input.port, protocol: 'tcp' as const, allocationId: '' }];
    const exposedPorts: Record<string, object> = {};
    const portBindings: Record<string, Array<{ HostIp?: string; HostPort?: string }>> = {};
    for (const port of ports) {
      const key = `${port.internalPort}/${port.protocol}`;
      exposedPorts[key] = {};
      portBindings[key] = [{ HostIp: GATEWAY_ENABLED && port.internalPort === MINECRAFT_INTERNAL_PORT ? GATEWAY_BACKEND_BIND : undefined, HostPort: String(port.hostPort) }];
    }
    const container = await this.docker.createContainer({
      name: this.containerName(input.id),
      Image: IMAGE,
      Env: env,
      Labels: labels,
      ExposedPorts: exposedPorts,
      HostConfig: {
        LogConfig: boundedLogs(),
        Binds: [`${serverDir}:/data`],
        PortBindings: portBindings,
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: input.memoryMb * 1024 * 1024,
        MemorySwap: input.memoryMb * 1024 * 1024,
        NanoCpus: Math.round(input.cpuPercent / 100 * 1_000_000_000),
      },
    });
    return container.id;
  }

  async fastermpImports() {
    const containers = await this.docker.listContainers({ all: true, filters: {
      label: ['padock.managed=true', 'padock.platform=fastermp', 'padock.fastermp-import=p11.200'],
    } });
    const candidates = [];
    for (const item of containers) {
      const id = item.Labels['padock.server-id'];
      if (item.Labels['padock.managed'] !== 'true' || item.Labels['padock.platform'] !== 'fastermp'
        || item.Labels['padock.fastermp-import'] !== 'p11.200' || !id || !/^[a-f0-9]{8}$/.test(id) || !item.Names.includes('/' + this.containerName(id))) continue;
      const info = await this.docker.getContainer(item.Id).inspect();
      const hostDir = path.join(padockEnv('HOST_SERVERS_DIR') || this.dataDir, id);
      const bindings = Object.entries((info.HostConfig.PortBindings ?? {}) as Record<string, Array<{ HostPort?: string }> | null>);
      const port = Number(bindings[0]?.[0].split('/')[0]);
      if (bindings.length !== 1 || bindings[0]?.[0] !== `${port}/udp`
        || bindings[0][1]?.length !== 1 || bindings[0][1][0]?.HostPort !== String(port)
        || info.HostConfig.Binds?.length !== 1 || info.HostConfig.Binds[0] !== hostDir + ':/data'
        || info.Config.User !== '1000:1000' || info.HostConfig.Privileged
        || info.Config.Image !== FASTERMP_IMAGE || !info.Config.Cmd?.includes('/data/sixm-server')) continue;
      const dir = path.join(this.dataDir, id);
      if (!(await lstat(dir).catch(() => null))?.isDirectory()
        || !(await lstat(path.join(dir, 'sixm-server')).catch(() => null))?.isFile()) continue;
      candidates.push({ id, name: item.Labels['padock.server-name'], port,
        memoryMb: (info.HostConfig.Memory ?? 0) / 1024 ** 2, cpuPercent: (info.HostConfig.NanoCpus ?? 0) / 10_000_000,
        diskMb: Number(item.Labels['padock.disk-mb']) });
    }
    return candidates;
  }

  private async createStandaloneServer(input: DockerServerInput, serverDir: string) {
    const runtime = standaloneRuntime(input);
    await this.ensureImage(runtime.Image);
    const directory = await lstat(serverDir);
    if (!directory.isDirectory()) throw new Error('Dossier du serveur invalide.');
    if (process.getuid?.() === 0) await chown(serverDir, 1000, 1000);
    const key = `${input.port}/${input.ports[0]!.protocol}`;
    const hostDir = path.join(padockEnv('HOST_SERVERS_DIR') || this.dataDir, input.id);
    const container = await this.docker.createContainer({
      ...runtime, name: this.containerName(input.id), WorkingDir: '/data',
      User: '1000:1000', OpenStdin: true, StdinOnce: false, Tty: true, StopSignal: 'SIGINT',
      Labels: {
        'padock.managed': 'true', 'padock.platform': input.platform, 'padock.server-id': input.id,
        'padock.server-name': input.name, 'padock.memory-mb': String(input.memoryMb),
        'padock.disk-mb': String(input.diskMb), 'padock.cpu-percent': String(input.cpuPercent),
      },
      ExposedPorts: { [key]: {} },
      HostConfig: {
        Binds: [`${hostDir}:/data`], LogConfig: boundedLogs(),
        PortBindings: { [key]: [{ HostPort: String(input.port) }] },
        CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'],
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: input.memoryMb * 1024 ** 2, MemorySwap: input.memoryMb * 1024 ** 2,
        NanoCpus: Math.round(input.cpuPercent * 10_000_000),
      },
    });
    return container.id;
  }

  private async createSteamServer(input: DockerServerInput, serverDir: string) {
    if (!input.steam || !input.ports.length) throw Object.assign(new Error('Configuration SteamCMD incomplète.'), { statusCode: 400 });
    await this.ensureImage(STEAMCMD_IMAGE);
    await this.installSteamApp(input, serverDir);
    const bo3Moon = input.steam.presetId === BO3_MOON_PRESET;
    if (bo3Moon) await this.installBo3Moon(input, serverDir);

    const exposedPorts: Record<string, object> = {};
    const portBindings: Record<string, Array<{ HostPort: string }>> = {};
    for (const port of input.ports) {
      const key = `${port.internalPort}/${port.protocol}`;
      exposedPorts[key] = {};
      portBindings[key] = [{ HostPort: String(port.hostPort) }];
    }
    const uniqueInternalPorts = [...new Set(input.ports.map((port) => port.internalPort))];
    const labels: Record<string, string> = {
      'padock.managed': 'true',
      'padock.platform': 'steamcmd',
      'padock.server-id': input.id,
      'padock.server-name': input.name,
      'padock.steam-preset': input.steam.presetId,
      'padock.steam-app-id': String(input.steam.appId),
      'padock.memory-mb': String(input.memoryMb),
      'padock.disk-mb': String(input.diskMb),
      'padock.cpu-percent': String(input.cpuPercent),
    };
    const env = [
      `STEAM_APP_ID=${input.steam.appId}`,
      `PADOCK_SERVER_NAME=${input.name}`,
      `PADOCK_STARTUP_COMMAND=${input.steam.startupCommand}`,
      `PADOCK_GAME_PORT=${uniqueInternalPorts[0]}`,
      `PADOCK_QUERY_PORT=${uniqueInternalPorts[1] ?? uniqueInternalPorts[0]}`,
    ];
    const command = bo3Moon ? [
      'set -e',
      'export DEBIAN_FRONTEND=noninteractive WINEDEBUG=-all WINEPREFIX=/data/wineprefix',
      'if ! command -v wine >/dev/null 2>&1 || ! command -v xvfb-run >/dev/null 2>&1; then apt-get update && apt-get install -y --no-install-recommends wine wine64 xvfb xauth; fi',
      'mkdir -p "$WINEPREFIX"',
      '/usr/bin/steamcmd +force_install_dir /data/server +login anonymous +@sSteamCmdForcePlatformType windows +app_update "$STEAM_APP_ID" +quit',
      'cd /data/server/UnrankedServer',
      'exec xvfb-run -a /bin/bash -lc "$PADOCK_STARTUP_COMMAND"',
    ].join('\n') : [
      'set -e',
      'mkdir -p /data/server',
      '/usr/bin/steamcmd +force_install_dir /data/server +login anonymous +app_update "$STEAM_APP_ID" +quit',
      'cd /data/server',
      'exec /bin/bash -lc "$PADOCK_STARTUP_COMMAND"',
    ].join('\n');
    const container = await this.docker.createContainer({
      name: this.containerName(input.id),
      Image: STEAMCMD_IMAGE,
      User: bo3Moon ? 'root' : undefined,
      Entrypoint: ['/bin/bash', '-lc'],
      Cmd: [command],
      Env: env,
      Labels: labels,
      WorkingDir: '/data/server',
      OpenStdin: true,
      StdinOnce: false,
      Tty: true,
      ExposedPorts: exposedPorts,
      HostConfig: {
        LogConfig: boundedLogs(),
        Binds: [`${serverDir}:/data`],
        PortBindings: portBindings,
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: input.memoryMb * 1024 * 1024,
        MemorySwap: input.memoryMb * 1024 * 1024,
        NanoCpus: Math.round(input.cpuPercent / 100 * 1_000_000_000),
      },
    });
    return container.id;
  }

  private async installBo3Moon(input: DockerServerInput, serverDir: string) {
    const serverRoot = path.join(serverDir, 'server', 'UnrankedServer');
    await stat(serverRoot).catch(() => { throw new Error('SteamCMD n’a pas installé le dossier UnrankedServer de BO3.'); });
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'padock-bo3-'));
    try {
      const [client, configs] = await Promise.all([downloadAsset(BO3_T7X_URL), downloadAsset(BO3_CONFIG_URL)]);
      if (client.subarray(0, 2).toString() !== 'MZ') throw new Error('Le téléchargement T7x ne contient pas un exécutable Windows valide.');
      if (configs[0] !== 0x1f || configs[1] !== 0x8b) throw new Error('Le téléchargement de la configuration T7x ne contient pas une archive gzip valide.');
      await writeFile(path.join(serverRoot, 't7x.exe'), client);
      const archive = path.join(temporary, 'config.tar.gz');
      await writeFile(archive, configs);
      await tar.x({ file: archive, cwd: temporary });
      const source = path.join(temporary, 't7-server-config-main');
      await cp(path.join(source, 't7x'), path.join(serverRoot, 't7x'), { recursive: true, force: false });
      await cp(path.join(source, 'zone'), path.join(serverRoot, 'zone'), { recursive: true, force: false });
      const configPath = path.join(serverRoot, 'zone', 'server_zm.cfg');
      const current = await readFile(configPath, 'utf8');
      const safeName = input.name.replace(/["\\\r\n]/g, '').slice(0, 40);
      const config = current
        .replace(/^set live_steam_server_name .*$/m, `set live_steam_server_name "${safeName}"`)
        .replace(/^set sv_maprotation .*$/m, 'set sv_maprotation "gametype zclassic map zm_moon"');
      await writeFile(configPath, config, 'utf8');
      await writeFile(path.join(serverRoot, 'MOON_FILES_REQUIRED.txt'), `Copiez depuis votre installation Steam de BO3 avec Zombies Chronicles vers ce dossier zone :\n${BO3_MOON_FILES.join('\n')}\n\nLe fichier zm_moon.fd doit aussi etre copie s'il est present.\n`, 'utf8');
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  private async installSteamApp(input: DockerServerInput, serverDir: string) {
    const windowsDepot = input.steam!.presetId === BO3_MOON_PRESET ? ['+@sSteamCmdForcePlatformType', 'windows'] : [];
    const installer = await this.docker.createContainer({
      name: `padock-install-${input.id}-${Date.now()}`,
      Image: STEAMCMD_IMAGE,
      Cmd: ['+force_install_dir', '/data/server', '+login', 'anonymous', ...windowsDepot, '+app_update', String(input.steam!.appId), 'validate', '+quit'],
      HostConfig: {
        Binds: [`${serverDir}:/data`], LogConfig: boundedLogs(),
        Memory: input.memoryMb * 1024 * 1024,
        MemorySwap: input.memoryMb * 1024 * 1024,
        NanoCpus: Math.round(input.cpuPercent / 100 * 1_000_000_000),
      },
    });
    try {
      await installer.start();
      const result = await installer.wait();
      if (result.StatusCode !== 0) {
        const logs = await installer.logs({ stdout: true, stderr: true, tail: 80 });
        throw Object.assign(new Error(`SteamCMD a échoué pour l’App ID ${input.steam!.appId} (code ${result.StatusCode}).\n${logs.toString().slice(-4000)}`), { statusCode: 502 });
      }
    } finally {
      await installer.remove({ force: true }).catch(() => undefined);
    }
  }

  async status(id: string): Promise<ServerStatus> {
    return (await this.state(id)).status;
  }

  async state(id: string): Promise<ServerState> {
    try {
      const info = await (await this.container(id)).inspect();
      const status = info.State.Running ? (info.State.Health?.Status === 'starting' ? 'starting' : 'running') : 'stopped';
      return {
        status,
        health: info.State.Health?.Status,
        exitCode: info.State.ExitCode,
        oomKilled: info.State.OOMKilled,
        restartCount: info.RestartCount,
        startedAt: info.State.StartedAt,
        finishedAt: info.State.FinishedAt,
        error: info.State.Error || undefined,
      };
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return { status: 'missing' };
      throw error;
    }
  }

  async states(ids: string[]) {
    const result: Record<string, ServerState> = {};
    let cursor = 0;
    const workers = Array.from({ length: Math.min(16, ids.length) }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        if (id) result[id] = await this.state(id);
      }
    });
    await Promise.all(workers);
    return result;
  }

  async metrics(id: string): Promise<ServerMetrics> {
    const state = await this.state(id);
    const diskBytes = await this.diskUsage(id);
    if (state.status !== 'running') return { status: state.status, cpuPercent: 0, memoryBytes: 0, memoryLimitBytes: 0, networkRxBytes: 0, networkTxBytes: 0, diskBytes };
    const stats = await this.stats(id);
    let playersOnline: number | undefined;
    let playersMax: number | undefined;
    if (await this.platform(id).catch(() => 'minecraft') === 'minecraft') {
      const players = await this.minecraftStatus(id).catch(() => null);
      if (players) { playersOnline = players.online; playersMax = players.max; }
    }
    return { status: state.status, ...stats, diskBytes, playersOnline, playersMax };
  }

  async metricsMany(ids: string[]) {
    const result: Record<string, ServerMetrics> = {};
    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, ids.length) }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        if (id) result[id] = await this.metrics(id);
      }
    });
    await Promise.all(workers);
    return result;
  }

  async action(id: string, action: 'start' | 'stop' | 'restart' | 'kill') {
    const container = await this.container(id);
    if (action === 'start') {
      const info = await container.inspect();
      if (readLabel(info.Config.Labels, 'steam-preset') === BO3_MOON_PRESET) {
        const zone = path.join(this.dataDir, id, 'server', 'UnrankedServer', 'zone');
        const missing = (await Promise.all(BO3_MOON_FILES.map(async (file) => await stat(path.join(zone, file)).then(() => undefined, () => file)))).filter((file): file is string => Boolean(file));
        if (missing.length) throw Object.assign(new Error(`Fichiers Moon manquants dans server/UnrankedServer/zone : ${missing.join(', ')}. Importez-les depuis votre BO3 Steam avec Zombies Chronicles.`), { statusCode: 409 });
      }
      const diskMb = Number(readLabel(info.Config.Labels, 'disk-mb') ?? 0);
      if (diskMb && await directorySize(path.join(this.dataDir, id)) > diskMb * 1024 * 1024) {
        throw Object.assign(new Error(`Quota disque dépassé (${diskMb} Mo).`), { statusCode: 409 });
      }
    }
    if (action === 'start') await container.start();
    if (action === 'stop') await container.stop({ t: 60 });
    if (action === 'restart') await container.restart({ t: 60 });
    if (action === 'kill') await container.kill();
    this.statsCache.delete(id);
    this.diskUsageCache.delete(id);
    this.networkCounters.delete(id);
  }

  async remove(id: string) {
    try { await (await this.container(id)).remove({ force: true }); }
    catch (error) { if ((error as { statusCode?: number }).statusCode !== 404) throw error; }
    this.networkCounters.delete(id);
    this.statsCache.delete(id);
    this.diskUsageCache.delete(id);
  }

  async updateResources(id: string, input: { memoryMb: number; cpuPercent: number; diskMb: number }) {
    if (await this.status(id) !== 'stopped') throw Object.assign(new Error('Arrêtez le serveur avant de modifier ses ressources.'), { statusCode: 409 });
    const usedBytes = await directorySize(path.join(this.dataDir, id));
    if (usedBytes > input.diskMb * 1024 * 1024) {
      throw Object.assign(new Error(`Le dossier utilise déjà ${Math.ceil(usedBytes / 1024 / 1024)} Mo. Choisissez un quota disque supérieur.`), { statusCode: 409 });
    }
    const container = await this.container(id);
    const info = await container.inspect();
    const originalEnv = info.Config.Env ?? [];
    const env = containerPlatform(info.Config.Labels) !== 'minecraft'
      ? originalEnv
      : originalEnv.filter((entry) => !['MEMORY=', 'INIT_MEMORY=', 'MAX_MEMORY='].some((prefix) => entry.startsWith(prefix))).concat(javaMemoryEnvironment(input.memoryMb));
    const labels: Record<string, string> = {
      ...info.Config.Labels,
      'padock.memory-mb': String(input.memoryMb),
      'padock.cpu-percent': String(input.cpuPercent),
      'padock.disk-mb': String(input.diskMb),
    };
    await container.remove({ force: true });
    try { await this.recreate(info, env, labels, input.memoryMb, input.cpuPercent); }
    catch (error) {
      await this.recreate(info, originalEnv, info.Config.Labels ?? {}).catch(() => undefined);
      throw error;
    }
  }

  async updateCrashPolicy(id: string, input: { enabled: boolean; maxRestarts: number }) {
    await (await this.container(id)).update({ RestartPolicy: input.enabled ? { Name: 'on-failure', MaximumRetryCount: input.maxRestarts } : { Name: 'no', MaximumRetryCount: 0 } });
  }

  async optimization(id: string) {
    const info = await (await this.container(id)).inspect();
    const env = info.Config.Env ?? [];
    return {
      profile: info.Config.Labels?.['padock.optimization-profile'] ?? 'manual',
      viewDistance: env.find((entry) => entry.startsWith('VIEW_DISTANCE='))?.split('=')[1],
      simulationDistance: env.find((entry) => entry.startsWith('SIMULATION_DISTANCE='))?.split('=')[1],
    };
  }

  async configureOptimization(id: string, settings: NonNullable<DockerServerInput['optimization']>) {
    const container = await this.container(id);
    const info = await container.inspect();
    if (info.State.Running) throw Object.assign(new Error('Arrêtez le serveur avant de modifier son profil.'), { statusCode: 409 });
    if (containerPlatform(info.Config.Labels) !== 'minecraft') throw Object.assign(new Error('Ce profil est réservé à Minecraft.'), { statusCode: 400 });
    const originalEnv = info.Config.Env ?? [];
    if (settings.profile !== 'manual' && originalEnv.some((entry) => ['OVERRIDE_SERVER_PROPERTIES=false', 'SKIP_SERVER_PROPERTIES=true'].includes(entry))) {
      throw Object.assign(new Error('Le conteneur désactive la gestion de server.properties : utilisez la configuration manuelle.'), { statusCode: 409 });
    }
    const env = originalEnv.filter((entry) => !entry.startsWith('VIEW_DISTANCE=') && !entry.startsWith('SIMULATION_DISTANCE=')).concat(optimizationEnvironment(settings));
    const labels = { ...info.Config.Labels, 'padock.optimization-profile': settings.profile };
    await container.remove({ force: true });
    try { await this.recreate(info, env, labels); }
    catch (error) {
      await this.recreate(info, originalEnv, info.Config.Labels ?? {}).catch(() => undefined);
      throw error;
    }
    return { ok: true };
  }

  async repair(input: DockerServerInput) {
    const current = await this.state(input.id);
    if (current.status === 'running' || current.status === 'starting') {
      throw Object.assign(new Error('Arrêtez le serveur avant de réparer son conteneur.'), { statusCode: 409 });
    }
    if (current.status === 'missing') {
      const serverPack = input.platform === 'minecraft' ? await existingServerPack(this.dataDir, input.id) : undefined;
      await this.create(input, serverPack);
      return;
    }

    if (input.platform === 'sixm' || input.platform === 'fastermp') {
      const currentContainer = await this.container(input.id);
      const info = await currentContainer.inspect();
      await this.ensureImage(standaloneRuntime(input).Image);
      await currentContainer.remove({ force: true });
      try { await this.create(input); }
      catch (error) {
        await this.recreate(info, info.Config.Env ?? [], info.Config.Labels ?? {}).catch(() => undefined);
        throw error;
      }
      return;
    }
    if (input.platform === 'steamcmd') {
      await (await this.container(input.id)).remove({ force: true });
      await this.create(input);
      return;
    }

    const container = await this.container(input.id);
    const info = await container.inspect();
    const originalEnv = info.Config.Env ?? [];
    const env = originalEnv.filter((entry) => !['TYPE=', 'VERSION=', 'MEMORY=', 'INIT_MEMORY=', 'MAX_MEMORY='].some((prefix) => entry.startsWith(prefix))).concat([
      `TYPE=${input.software}`,
      `VERSION=${input.version}`,
      ...javaMemoryEnvironment(input.memoryMb),
    ]);
    const labels: Record<string, string> = {
      ...info.Config.Labels,
      'padock.server-name': input.name,
      'padock.memory-mb': String(input.memoryMb),
      'padock.cpu-percent': String(input.cpuPercent),
      'padock.disk-mb': String(input.diskMb),
    };
    await container.remove({ force: true });
    try { await this.recreate(info, env, labels, input.memoryMb, input.cpuPercent); }
    catch (error) {
      await this.recreate(info, originalEnv, info.Config.Labels ?? {}).catch(() => undefined);
      throw error;
    }
  }

  async configureCurseForgeServerPack(id: string, input: { software: string; version: string; memoryMb?: number; relativePath: string; projectId: number; fileId: number; filename: string }) {
    if (await this.status(id) !== 'stopped') throw Object.assign(new Error('Arrêtez le serveur avant de changer de modpack.'), { statusCode: 409 });
    const genericPack = containerPackPath(input.relativePath);
    const container = await this.container(id);
    const info = await container.inspect();
    const originalEnv = info.Config.Env ?? [];
    const managedPrefixes = ['TYPE=', 'VERSION=', 'MODPACK_PLATFORM=', 'MOD_PLATFORM=', 'CF_API_KEY=', 'CF_PAGE_URL=', 'CF_SLUG=', 'CF_FILE_ID=', 'CF_FILENAME_MATCHER=', 'CF_FORCE_SYNCHRONIZE=', 'GENERIC_PACK=', 'GENERIC_PACKS=', 'FORCE_GENERIC_PACK_UPDATE=', 'SKIP_GENERIC_PACK_UPDATE_CHECK=', 'SKIP_GENERIC_PACK_CHECKSUM=', 'USE_MODPACK_START_SCRIPT='];
    if (input.memoryMb) managedPrefixes.push('MEMORY=', 'INIT_MEMORY=', 'MAX_MEMORY=');
    const env = originalEnv.filter((entry) => !managedPrefixes.some((prefix) => entry.startsWith(prefix))).concat([
      `TYPE=${input.software}`, `VERSION=${input.version}`, `GENERIC_PACK=${genericPack}`, 'USE_MODPACK_START_SCRIPT=true',
      ...(input.memoryMb ? javaMemoryEnvironment(input.memoryMb) : []),
    ]);
    const labels: Record<string, string> = { ...info.Config.Labels, 'padock.modpack-provider': 'curseforge', 'padock.modpack-mode': 'server-pack', 'padock.modpack-project-id': String(input.projectId), 'padock.modpack-file-id': String(input.fileId), 'padock.modpack-filename': input.filename };
    if (input.memoryMb) labels['padock.memory-mb'] = String(input.memoryMb);
    delete labels['panelmc.modpack-page'];
    delete labels['padock.modpack-page'];
    await container.remove({ force: true });
    try { await this.recreate(info, env, labels, input.memoryMb); }
    catch (error) {
      await this.recreate(info, originalEnv, info.Config.Labels ?? {}).catch(() => undefined);
      throw error;
    }
  }

  async command(id: string, command: string) {
    const container = await this.container(id);
    const info = await container.inspect();
    if (containerPlatform(info.Config.Labels) !== 'minecraft') {
      const stream = await container.attach({ stream: true, stdin: true, stdout: false, stderr: false, hijack: true });
      stream.write(`${command}\n`);
      stream.end();
      return 'Commande envoyée à l’entrée standard du serveur.';
    }
    const exec = await container.exec({ Cmd: ['rcon-cli', command], AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ hijack: true });
    return await new Promise<string>((resolve, reject) => {
      let output = '';
      stream.on('data', (chunk: Buffer) => { output += chunk.length > 8 ? chunk.subarray(8).toString() : chunk.toString(); });
      stream.on('end', () => resolve(output.trim()));
      stream.on('error', reject);
    });
  }

  async logs(id: string, tail: number) {
    return (await this.container(id)).logs({ follow: true, stdout: true, stderr: true, timestamps: false, tail });
  }

  async minecraftStatus(id: string) {
    const info = await (await this.container(id)).inspect();
    const binding = (info.NetworkSettings?.Ports?.[`${MINECRAFT_INTERNAL_PORT}/tcp`] ?? []).find((entry) => entry !== undefined);
    const host = binding?.HostIp === '0.0.0.0' || binding?.HostIp == null ? '127.0.0.1' : binding.HostIp;
    const port = Number(binding?.HostPort ?? MINECRAFT_INTERNAL_PORT);
    return statusPing(host, port, 3000);
  }

  async updatePorts(id: string, ports: Array<{ internalPort: number; protocol: 'tcp' | 'udp'; hostPort?: number }>) {
    const container = await this.container(id);
    const info = await container.inspect();
    if (containerPlatform(info.Config.Labels) !== 'minecraft') throw Object.assign(new Error('Les ports sont définis par le profil du jeu.'), { statusCode: 409 });
    const current = (info.HostConfig.PortBindings as Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | undefined) ?? {};
    const gameKey = `${MINECRAFT_INTERNAL_PORT}/tcp`;
    const bindings: Record<string, Array<{ HostIp?: string; HostPort?: string }>> = {};
    const exposed: Record<string, object> = {};
    if (current[gameKey]) { bindings[gameKey] = current[gameKey]!.map((binding) => ({ ...binding })); exposed[gameKey] = {}; }
    for (const port of ports) {
      const key = `${port.internalPort}/${port.protocol}`;
      const existing = current[key]?.[0]?.HostPort ? Number(current[key]![0]!.HostPort) : undefined;
      const hostPort = port.hostPort ?? existing ?? await findFreeHostPort(port.internalPort);
      bindings[key] = [{ HostIp: undefined, HostPort: String(hostPort) }];
      exposed[key] = {};
    }
    const originalExposed = info.Config.ExposedPorts;
    const originalBindings = info.HostConfig.PortBindings;
    info.Config.ExposedPorts = exposed;
    info.HostConfig.PortBindings = bindings;
    await container.remove({ force: true });
    try { await this.recreate(info, info.Config.Env ?? [], info.Config.Labels ?? {}); }
    catch (error) {
      info.Config.ExposedPorts = originalExposed;
      info.HostConfig.PortBindings = originalBindings;
      await this.recreate(info, info.Config.Env ?? [], info.Config.Labels ?? {}).catch(() => undefined);
      throw error;
    }
    return Object.keys(bindings).filter((key) => key !== gameKey).map((key) => {
      const [internalPort, protocol] = key.split('/');
      return { internalPort: Number(internalPort), protocol: protocol as 'tcp' | 'udp', hostPort: Number(bindings[key]![0]!.HostPort ?? 0) };
    });
  }

  async platform(id: string) {
    const info = await (await this.container(id)).inspect();
    return containerPlatform(info.Config.Labels);
  }

  async stats(id: string) {
    return this.statsCache.get(id, () => this.readStats(id));
  }

  private async readStats(id: string) {
    const value = await (await this.container(id)).stats({ stream: false });
    const cpuDelta = value.cpu_stats.cpu_usage.total_usage - value.precpu_stats.cpu_usage.total_usage;
    const systemDelta = value.cpu_stats.system_cpu_usage - value.precpu_stats.system_cpu_usage;
    const cores = value.cpu_stats.online_cpus ?? value.cpu_stats.cpu_usage.percpu_usage?.length ?? 1;
    const cpuPercent = systemDelta > 0 && cpuDelta > 0 ? cpuDelta / systemDelta * cores * 100 : 0;
    const cache = value.memory_stats.stats?.inactive_file ?? value.memory_stats.stats?.cache ?? 0;
    const memoryBytes = Math.max(0, (value.memory_stats.usage ?? 0) - cache);
    const networks = Object.values(value.networks ?? {});
    const currentNetwork: NetworkCounterSample = {
      rxBytes: networks.reduce((total, item) => total + item.rx_bytes, 0),
      txBytes: networks.reduce((total, item) => total + item.tx_bytes, 0),
      measuredAt: Date.now(),
    };
    const networkRates = calculateNetworkRates(currentNetwork, this.networkCounters.get(id));
    this.networkCounters.set(id, currentNetwork);
    return {
      cpuPercent: Math.round(cpuPercent * 100) / 100,
      memoryBytes,
      memoryLimitBytes: value.memory_stats.limit ?? 0,
      networkRxBytes: networkRates.rxBytesPerSecond,
      networkTxBytes: networkRates.txBytesPerSecond,
    };
  }

  async diskUsage(id: string) {
    return this.diskUsageCache.get(id, async () => {
      try { return await directorySize(path.join(this.dataDir, id)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
    });
  }

  private async container(id: string) {
    const current = this.docker.getContainer(this.containerName(id));
    try { await current.inspect(); return current; }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      const legacy = this.docker.getContainer(`panelmc-${id}`);
      try { await legacy.inspect(); return legacy; }
      catch (legacyError) {
        if ((legacyError as { statusCode?: number }).statusCode !== 404) throw legacyError;
        throw Object.assign(new Error(`Conteneur Padock ${id} introuvable.`), { statusCode: 404, code: 'PADOCK_CONTAINER_NOT_FOUND' });
      }
    }
  }

  private containerName(id: string) { return `padock-${id}`; }

  private async recreate(info: Docker.ContainerInspectInfo, env: string[], labels: Record<string, string>, memoryMb?: number, cpuPercent?: number) {
    const memoryBytes = memoryMb ? memoryMb * 1024 * 1024 : info.HostConfig.Memory;
    const originalPortBindings = info.HostConfig.PortBindings as Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | undefined;
    const portBindings = GATEWAY_ENABLED && containerPlatform(labels) === 'minecraft'
      ? Object.fromEntries(Object.entries(originalPortBindings ?? {}).map(([key, bindings]) => [key, bindings?.map((binding) => key === `${MINECRAFT_INTERNAL_PORT}/tcp` ? { ...binding, HostIp: GATEWAY_BACKEND_BIND } : { ...binding }) ?? []]))
      : info.HostConfig.PortBindings;
    await this.docker.createContainer({
      name: info.Name.replace(/^\//, ''),
      Image: info.Config.Image,
      User: info.Config.User,
      StopSignal: ['sixm', 'fastermp'].includes(containerPlatform(labels)) ? 'SIGINT' : undefined,
      Env: env,
      Labels: labels,
      ExposedPorts: info.Config.ExposedPorts,
      Cmd: info.Config.Cmd,
      Entrypoint: info.Config.Entrypoint,
      WorkingDir: info.Config.WorkingDir,
      OpenStdin: info.Config.OpenStdin,
      StdinOnce: info.Config.StdinOnce,
      Tty: info.Config.Tty,
      HostConfig: {
        LogConfig: info.HostConfig.LogConfig?.Type && info.HostConfig.LogConfig.Type !== 'json-file'
          ? info.HostConfig.LogConfig : boundedLogs(),
        Binds: info.HostConfig.Binds,
        CapDrop: info.HostConfig.CapDrop,
        SecurityOpt: info.HostConfig.SecurityOpt,
        PortBindings: portBindings,
        RestartPolicy: info.HostConfig.RestartPolicy,
        Memory: memoryBytes,
        MemorySwap: memoryMb ? memoryBytes : info.HostConfig.MemorySwap,
        NanoCpus: cpuPercent ? Math.round(cpuPercent / 100 * 1_000_000_000) : info.HostConfig.NanoCpus,
      },
    });
  }

  private async ensureImage(image: string) {
    const current = this.imageReady.get(image);
    if (current) return current;
    const pending = this.prepareImage(image);
    this.imageReady.set(image, pending);
    try { await pending; }
    catch (error) { this.imageReady.delete(image); throw error; }
  }

  private async prepareImage(image: string) {
    try { await this.docker.getImage(image).inspect(); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      const stream = await this.docker.pull(image);
      await new Promise<void>((resolve, reject) => this.docker.modem.followProgress(stream, (err) => err ? reject(err) : resolve()));
    }
  }
}

async function downloadAsset(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Téléchargement BO3/T7x échoué (${response.status}) : ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

const FASTERMP_IMAGE = 'ghcr.io/traidy2222/fastermp-server:p11.200';

function standaloneRuntime(input: DockerServerInput) {
  if (input.platform !== 'fastermp') return sixmRuntime(input);
  const flags = ['--who', 'friends', '--bind', '0.0.0.0:' + input.port, '--no-open-port', '--name', input.name];
  // An imported installation must keep its own executable even after a repair.
  // New instances use the packaged entrypoint, which seeds the stock resources.
  return {
    Image: FASTERMP_IMAGE, Env: ['HOME=/data'],
    ...(input.version === 'p11.200-local'
      ? { Entrypoint: ['/usr/bin/tini'], Cmd: ['--', '/data/sixm-server', ...flags] }
      : { Cmd: flags }),
  };
}

function containerPlatform(labels: Record<string, string>) {
  const platform = readLabel(labels, 'platform');
  return platform === 'steamcmd' || platform === 'sixm' || platform === 'fastermp' ? platform : 'minecraft';
}

function boundedLogs() {
  return { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } };
}

function optimizationEnvironment(settings?: DockerServerInput['optimization']) {
  if (!settings || settings.profile === 'manual') return [];
  return [
    ...(settings.viewDistance ? [`VIEW_DISTANCE=${settings.viewDistance}`] : []),
    ...(settings.simulationDistance ? [`SIMULATION_DISTANCE=${settings.simulationDistance}`] : []),
  ];
}

export function javaMemoryEnvironment(containerMemoryMb: number) {
  const maximumMb = Math.max(768, Math.floor(containerMemoryMb * 0.8));
  const initialMb = Math.min(maximumMb, Math.max(512, Math.min(2048, Math.floor(maximumMb * 0.25))));
  return [`INIT_MEMORY=${initialMb}M`, `MAX_MEMORY=${maximumMb}M`];
}

export function calculateNetworkRates(current: NetworkCounterSample, previous?: NetworkCounterSample) {
  if (!previous || current.measuredAt <= previous.measuredAt || current.rxBytes < previous.rxBytes || current.txBytes < previous.txBytes) {
    return { rxBytesPerSecond: 0, txBytesPerSecond: 0 };
  }
  const elapsedSeconds = (current.measuredAt - previous.measuredAt) / 1000;
  return {
    rxBytesPerSecond: Math.round((current.rxBytes - previous.rxBytes) / elapsedSeconds),
    txBytesPerSecond: Math.round((current.txBytes - previous.txBytes) / elapsedSeconds),
  };
}

function containerPackPath(relativePath: string) {
  if (!/^\.(?:padock|panelmc)\/server-packs\/[a-zA-Z0-9._+()-]+\.zip$/.test(relativePath)) {
    throw Object.assign(new Error('Chemin de server pack invalide.'), { statusCode: 400 });
  }
  return `/data/${relativePath}`;
}

function readLabel(labels: Record<string, string> | undefined, name: string) {
  return labels?.[`padock.${name}`] ?? labels?.[`panelmc.${name}`];
}

async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) total += await directorySize(target);
    else if (entry.isFile()) total += (await stat(target)).size;
  }
  return total;
}

function writeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);
  return Buffer.from(bytes);
}

function readVarInt(buffer: Buffer, offset: number) {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < buffer.length) {
    const byte = buffer[index++]!;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return { value: value >>> 0, offset: index };
}

function statusPing(host: string, port: number, timeoutMs: number): Promise<{ online: number; max: number } | null> {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (result: { online: number; max: number } | null) => { if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); resolve(result); } };
    timer = setTimeout(() => finish(null), timeoutMs);
    socket.on('connect', () => {
      try {
        const address = Buffer.from(host, 'utf8');
        const handshake = Buffer.concat([writeVarInt(0), writeVarInt(-1), writeVarInt(address.length), address, ushort(port), writeVarInt(1)]);
        socket.write(Buffer.concat([writeVarInt(handshake.length), handshake, writeVarInt(1), writeVarInt(0)]));
      } catch { finish(null); }
    });
    let received = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      try {
        const { value: frameLength, offset: afterLength } = readVarInt(received, 0);
        if (afterLength + frameLength > received.length) return;
        const { value: packetId, offset: afterId } = readVarInt(received, afterLength);
        if (packetId !== 0) return finish(null);
        const { value: jsonLength, offset: jsonStart } = readVarInt(received, afterId);
        if (jsonStart + jsonLength > received.length) return;
        const status = JSON.parse(received.subarray(jsonStart, jsonStart + jsonLength).toString('utf8')) as { players?: { online?: number; max?: number } };
        finish(status.players?.online != null && status.players?.max != null ? { online: status.players.online, max: status.players.max } : null);
      } catch { return; }
    });
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
  });
}

function ushort(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(value);
  return buffer;
}

function findFreeHostPort(preferred: number) {
  return isPortListening(preferred).then((occupied) => occupied ? ephemeralFreePort() : preferred);
}

function isPortListening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    const done = (result: boolean) => { socket.destroy(); resolve(result); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function ephemeralFreePort() {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const address = server.address() as net.AddressInfo;
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function existingServerPack(dataDir: string, id: string) {
  for (const metadataDirectory of ['.padock', '.panelmc']) {
    const directory = path.join(dataDir, id, metadataDirectory, 'server-packs');
    try {
      const archives = (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.zip'))
        .sort((left, right) => left.name.localeCompare(right.name));
      const archive = archives.at(-1);
      if (archive) return { relativePath: `${metadataDirectory}/server-packs/${archive.name}`, projectId: 0, fileId: 0, filename: archive.name };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}
