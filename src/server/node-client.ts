import { Readable } from 'node:stream';
import type { OptimizationSettings } from './minecraft-optimization.js';
import type { MinecraftServer, NodeRecord, ServerPlatform, ServerPort, ServerSoftware, SftpAccount, SteamServerConfig } from './types.js';

export interface NodeHealth {
  sixm?: { ready: boolean; message?: string };
  fastermp?: { ready: boolean; message?: string };
  ok: boolean;
  docker: boolean;
  hostname: string;
  version: string;
  memory: { total: number; free: number };
  cpu: { cores: number; load: number[] };
  sftp?: { enabled: boolean; port: number };
  curseForge?: { configured: boolean };
  gateway?: { enabled: boolean; port: number };
  backups?: { remoteConfigured: boolean };
}

export interface ServerStats {
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  networkRxBytes: number;
  networkTxBytes: number;
  diskBytes: number;
}

export interface RemoteServerMetrics extends ServerStats {
  status: RemoteServerState['status'];
  playersOnline?: number;
  playersMax?: number;
}

export interface RemoteServerState {
  status: 'running' | 'stopped' | 'missing' | 'starting';
  health?: string;
  exitCode?: number;
  oomKilled?: boolean;
  restartCount?: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface RemoteServerPack {
  projectId: number;
  fileId: number;
  url: string;
  filename: string;
  hash: string;
  algorithm: 'sha1' | 'md5';
}

export class NodeClient {
  constructor(private node: NodeRecord) {}

  fastermpImports() {
    return this.request<Array<{ id: string; name: string; port: number; memoryMb: number; cpuPercent: number; diskMb: number }>>('/v1/fastermp/imports');
  }

  health() {
    return this.request<NodeHealth>('/v1/health');
  }

  create(input: {
    id: string;
    name: string;
    platform: ServerPlatform;
    software: ServerSoftware;
    version: string;
    memoryMb: number;
    cpuPercent: number;
    diskMb: number;
    port: number;
    ports: ServerPort[];
    steam?: SteamServerConfig;
  }, serverPack?: RemoteServerPack, optimization?: OptimizationSettings) {
    return this.request<{ dockerId: string }>('/v1/servers', { method: 'POST', body: JSON.stringify({ ...input, serverPack, optimization }) }, 30 * 60_000);
  }

  optimization(server: MinecraftServer) { return this.request<{ profile: string; viewDistance?: string; simulationDistance?: string }>(`/v1/servers/${server.id}/optimization`); }
  configureOptimization(server: MinecraftServer, settings: OptimizationSettings) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/optimization`, { method: 'PUT', body: JSON.stringify(settings) }, 90_000); }

  status(server: MinecraftServer) {
    return this.state(server).then((result) => result.status);
  }

  state(server: Pick<MinecraftServer, 'id'>) { return this.request<RemoteServerState>(`/v1/servers/${server.id}/status`); }
  async states(servers: MinecraftServer[]) {
    if (!servers.length) return Promise.resolve({} as Record<string, RemoteServerState>);
    try { return await this.request<Record<string, RemoteServerState>>('/v1/servers/statuses', { method: 'POST', body: JSON.stringify({ ids: servers.map((server) => server.id) }) }); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      return Object.fromEntries(await Promise.all(servers.map(async (server) => [server.id, await this.state(server)] as const)));
    }
  }
  updateResources(server: MinecraftServer, input: { memoryMb: number; cpuPercent: number; diskMb: number }) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/resources`, { method: 'PUT', body: JSON.stringify(input) }, 60_000); }
  updateCrashPolicy(server: MinecraftServer, input: { enabled: boolean; maxRestarts: number }) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/crash-policy`, { method: 'PUT', body: JSON.stringify(input) }); }
  updatePorts(server: MinecraftServer, ports: Array<{ internalPort: number; protocol: 'tcp' | 'udp'; hostPort?: number }>) { return this.request<{ ports: Array<{ internalPort: number; protocol: 'tcp' | 'udp'; hostPort: number }> }>(`/v1/servers/${server.id}/ports`, { method: 'PUT', body: JSON.stringify({ ports }) }, 60_000); }

  stats(server: MinecraftServer) { return this.request<ServerStats>(`/v1/servers/${server.id}/stats`); }
  metrics(server: MinecraftServer) { return this.request<RemoteServerMetrics>(`/v1/servers/${server.id}/metrics`, {}, 30_000); }
  async metricsMany(servers: MinecraftServer[]) {
    if (!servers.length) return {} as Record<string, RemoteServerMetrics>;
    try { return await this.request<Record<string, RemoteServerMetrics>>('/v1/servers/metrics', { method: 'POST', body: JSON.stringify({ ids: servers.map((server) => server.id) }) }, 60_000); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      return Object.fromEntries(await Promise.all(servers.map(async (server) => [server.id, await this.metrics(server)] as const)));
    }
  }
  files(server: MinecraftServer, relative = '') { return this.request<Array<{ name: string; path: string; type: 'file' | 'directory'; size: number; modifiedAt: string }>>(`/v1/servers/${server.id}/files?path=${encodeURIComponent(relative)}`); }
  readFile(server: MinecraftServer, relative: string) { return this.request<{ content: string }>(`/v1/servers/${server.id}/files/content?path=${encodeURIComponent(relative)}`); }
  writeFile(server: MinecraftServer, relative: string, content: string) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/files/content`, { method: 'PUT', body: JSON.stringify({ path: relative, content }) }); }
  uploadFile(server: MinecraftServer, relative: string, content: Buffer) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/files/upload?path=${encodeURIComponent(relative)}`, { method: 'PUT', body: Uint8Array.from(content), headers: { 'Content-Type': 'application/octet-stream' } }, 10 * 60_000); }
  downloadFile(server: MinecraftServer, relative: string) { return this.requestBuffer(`/v1/servers/${server.id}/files/download?path=${encodeURIComponent(relative)}`, 10 * 60_000); }
  renameFile(server: MinecraftServer, source: string, destination: string) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/files/rename`, { method: 'POST', body: JSON.stringify({ source, destination }) }); }
  chooseServerJar(server: MinecraftServer, relative: string) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/files/jar`, { method: 'POST', body: JSON.stringify({ path: relative }) }); }
  makeDirectory(server: MinecraftServer, relative: string) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/files/directory`, { method: 'POST', body: JSON.stringify({ path: relative }) }); }
  deleteFile(server: MinecraftServer, relative: string) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/files`, { method: 'DELETE', body: JSON.stringify({ path: relative }) }); }
  runtime(server: MinecraftServer) { return this.request<{ minecraftVersion?: string }>(`/v1/servers/${server.id}/runtime`); }
  installedContent(server: MinecraftServer, kind: 'plugin' | 'mod') { return this.request<Array<{ name: string; path: string; size: number; modifiedAt: string }>>(`/v1/servers/${server.id}/content?kind=${kind}`); }
  installContent(server: MinecraftServer, input: { kind: 'plugin' | 'mod'; url: string; filename: string; hash: string; algorithm: 'sha1' | 'md5' }) { return this.request<{ name: string; path: string; size: number }>(`/v1/servers/${server.id}/content/install`, { method: 'POST', body: JSON.stringify(input) }, 30 * 60_000); }
  configureCurseForgeModpack(server: MinecraftServer, serverPack: RemoteServerPack) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/content/modpack`, { method: 'POST', body: JSON.stringify({ software: server.software, version: server.version, serverPack }) }, 30 * 60_000); }
  backups(server: MinecraftServer) { return this.request<Array<{ id: string; name: string; size: number; createdAt: string }>>(`/v1/servers/${server.id}/backups`); }
  createBackup(server: MinecraftServer, name?: string) { return this.request<{ id: string; name: string; size: number; checksum?: string; local?: boolean; remote?: boolean; createdAt: string }>(`/v1/servers/${server.id}/backups`, { method: 'POST', body: JSON.stringify({ name, remote: server.backupPolicy.remoteEnabled }) }, 30 * 60_000); }
  restoreBackup(server: MinecraftServer, backupId: string) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/backups/${encodeURIComponent(backupId)}/restore`, { method: 'POST' }, 30 * 60_000); }
  deleteBackup(server: MinecraftServer, backupId: string) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/backups/${encodeURIComponent(backupId)}`, { method: 'DELETE' }); }
  pruneBackups(server: MinecraftServer, retention: number) { return this.request<{ deleted: number }>(`/v1/servers/${server.id}/backups/prune`, { method: 'POST', body: JSON.stringify({ retention }) }, 30 * 60_000); }
  cloneData(source: MinecraftServer, destination: MinecraftServer) { return this.request<{ ok: true }>(`/v1/servers/${source.id}/clone/${destination.id}`, { method: 'POST' }, 30 * 60_000); }

  async transferBackupTo(server: MinecraftServer, backupId: string, destination: NodeClient, destinationServer: MinecraftServer) {
    const sourceResponse = await fetch(this.url(`/v1/servers/${server.id}/backups/${encodeURIComponent(backupId)}/export`), { headers: this.headers(), signal: AbortSignal.timeout(60 * 60_000) });
    if (!sourceResponse.ok || !sourceResponse.body) throw new Error(await errorFrom(sourceResponse));
    const checksum = sourceResponse.headers.get('x-padock-checksum'); if (!checksum) throw new Error('Le nœud source n’a pas fourni l’empreinte de la sauvegarde.');
    const headers = new Headers(destination.headers()); headers.set('Content-Type', 'application/x-padock-backup'); headers.set('X-Padock-Checksum', checksum);
    const length = sourceResponse.headers.get('content-length'); if (length) headers.set('Content-Length', length);
    const response = await fetch(destination.url(`/v1/servers/${destinationServer.id}/backups/${encodeURIComponent(backupId)}/import`), { method: 'PUT', headers, body: sourceResponse.body, duplex: 'half', signal: AbortSignal.timeout(60 * 60_000) } as RequestInit & { duplex: 'half' });
    if (!response.ok) throw Object.assign(new Error(await errorFrom(response)), { statusCode: response.status });
    return await response.json() as { id: string; name: string; size: number; checksum: string; createdAt: string };
  }
  syncSftpAccount(account: SftpAccount) { return this.request<{ ok: true }>(`/v1/sftp/accounts/${account.id}`, { method: 'PUT', body: JSON.stringify({ serverId: account.serverId, username: account.username, passwordHash: account.passwordHash, salt: account.salt, paths: account.paths, readOnly: account.readOnly, enabled: account.enabled }) }); }
  deleteSftpAccount(accountId: string) { return this.request<{ ok: true }>(`/v1/sftp/accounts/${accountId}`, { method: 'DELETE' }); }
  deleteServerSftpAccounts(server: MinecraftServer) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/sftp/accounts`, { method: 'DELETE' }); }

  action(server: MinecraftServer, action: 'start' | 'stop' | 'restart' | 'kill') {
    return this.request<{ ok: true }>(`/v1/servers/${server.id}/${action}`, { method: 'POST' }, 90_000);
  }

  repair(server: MinecraftServer) {
    return this.request<{ ok: true }>(`/v1/servers/${server.id}/repair`, { method: 'POST', body: JSON.stringify(server) }, 2 * 60_000);
  }

  command(server: MinecraftServer, command: string) {
    return this.request<{ output: string }>(`/v1/servers/${server.id}/command`, { method: 'POST', body: JSON.stringify({ command }) });
  }

  remove(server: MinecraftServer) {
    return this.request<{ ok: true }>(`/v1/servers/${server.id}`, { method: 'DELETE' });
  }
  removeData(server: MinecraftServer) { return this.request<{ ok: true }>(`/v1/servers/${server.id}/data`, { method: 'DELETE' }, 10 * 60_000); }

  async logs(server: MinecraftServer, tail = 200) {
    const response = await fetch(this.url(`/v1/servers/${server.id}/logs?tail=${tail}`), { headers: this.headers() });
    if (!response.ok || !response.body) throw new Error(await errorFrom(response));
    return Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
  }

  private async request<T>(route: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.node.token}`);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const response = await fetch(this.url(route), {
      ...init,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw Object.assign(new Error(await errorFrom(response)), { statusCode: response.status });
    return await response.json() as T;
  }

  private async requestBuffer(route: string, timeoutMs: number) {
    const response = await fetch(this.url(route), { headers: this.headers(), signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(await errorFrom(response));
    const disposition = response.headers.get('content-disposition') ?? '';
    const name = disposition.match(/filename="([^"]+)"/)?.[1] ?? 'download.bin';
    return { content: Buffer.from(await response.arrayBuffer()), name, contentType: response.headers.get('content-type') ?? 'application/octet-stream' };
  }

  private headers() {
    return { Authorization: `Bearer ${this.node.token}` };
  }

  private url(route: string) {
    return `${this.node.url.replace(/\/$/, '')}${route}`;
  }
}

async function errorFrom(response: Response) {
  const body = await response.json().catch(() => ({})) as { error?: string };
  return body.error ?? `Le nœud a répondu HTTP ${response.status}.`;
}
