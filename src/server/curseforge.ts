import type { MinecraftServer } from './types.js';

const API = 'https://api.curseforge.com/v1';
const MINECRAFT_GAME_ID = 432;
const CLASS_IDS = { plugin: 5, mod: 6, modpack: 4471 } as const;

export type ContentKind = keyof typeof CLASS_IDS;
type SoftwareContext = Pick<MinecraftServer, 'software'>;
const loaders = { FORGE: 1, FABRIC: 4, NEOFORGE: 6 } as const;
type Loader = keyof typeof loaders;
type SearchContext = { software: SoftwareContext['software'] | 'AUTO' };
const loaderNames = Object.keys(loaders) as Loader[];

export interface CurseForgeProject {
  id: number;
  slug: string;
  title: string;
  description: string;
  author: string;
  iconUrl?: string;
  downloads: number;
  updatedAt: string;
  projectType: ContentKind;
  categories?: string[];
  minecraftVersion?: string;
  software?: Loader;
  mainFileId?: number;
  recommendedMemoryMb?: number;
  recommendedDiskMb?: number;
}

export interface CurseForgeFile {
  projectId: number;
  fileId: number;
  displayName: string;
  url: string;
  filename: string;
  hash: string;
  algorithm: 'sha1' | 'md5';
  size: number;
}

interface ApiProject {
  id: number;
  name: string;
  slug: string;
  summary: string;
  downloadCount: number;
  dateModified: string;
  authors: Array<{ name: string }>;
  logo?: { thumbnailUrl?: string };
  latestFiles?: ApiFile[];
  mainFileId?: number;
  latestFilesIndexes?: Array<{ fileId: number; gameVersion: string; modLoader?: number }>;
  categories?: Array<{ name: string }>;
}

interface ApiFile {
  id: number;
  modId: number;
  displayName: string;
  fileName: string;
  releaseType: number;
  fileLength: number;
  downloadUrl?: string;
  hashes: Array<{ value: string; algo: number }>;
  dependencies: Array<{ modId: number; relationType: number }>;
  isServerPack?: boolean;
  serverPackFileId?: number;
  parentProjectFileId?: number;
  isAvailable?: boolean;
  gameVersions?: string[];
  sortableGameVersions?: Array<{ gameVersion?: string; gameVersionName?: string }>;
}

function apiKey() {
  // Some deployment UIs preserve the outer .env quotes literally.
  return process.env.CURSEFORGE_API_KEY?.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

export function curseForgeConfigured() { return Boolean(apiKey()); }

export function allowedKinds(server: SoftwareContext): ContentKind[] {
  if (server.software === 'PAPER' || server.software === 'PURPUR') return ['plugin'];
  if (server.software === 'FABRIC' || server.software === 'FORGE' || server.software === 'NEOFORGE') return ['mod', 'modpack'];
  return [];
}

export async function searchCurseForge(server: SearchContext, kind: ContentKind, query: string, minecraftVersion?: string): Promise<CurseForgeProject[]> {
  const { software } = server;
  if (software === 'AUTO') {
    if (kind !== 'modpack') throw httpError(400, 'La détection automatique est réservée aux modpacks.');
  } else assertKind({ software }, kind);
  const params = new URLSearchParams({
    gameId: String(MINECRAFT_GAME_ID), classId: String(CLASS_IDS[kind]), pageSize: '24', sortField: '2', sortOrder: 'desc',
  });
  if (query) params.set('searchFilter', query);
  if (minecraftVersion) params.set('gameVersion', minecraftVersion);
  // /mods/search requires gameVersion when modLoaderType is supplied.
  const loader = loaderNames.find((name) => name === software);
  if (loader && (minecraftVersion || kind !== 'modpack')) params.set('modLoaderType', String(loaders[loader]));
  const { data } = await request<{ data: ApiProject[] }>(`/mods/search?${params}`);
  if (kind !== 'modpack') return data.map((project) => projectInfo(project, kind));

  // Keep the popularity order within a group, but show an exact title before
  // an unrelated hit whose author or description happened to match.
  const term = query.toLowerCase().trim();
  if (term) {
    const rank = ({ name, slug }: ApiProject) => {
      const title = name.trim().toLowerCase();
      if (title === term || slug === term) return 0;
      if (title.startsWith(term)) return 1;
      return title.includes(term) ? 2 : 3;
    };
    data.sort((a, b) => rank(a) - rank(b));
  }
  const matches = data.map((project) => pickPack(project.latestFiles ?? [], project.id, loader, minecraftVersion, project));
  const enough = () => matches.filter(Boolean).length >= 8;
  const skipHistory = !term && enough();
  // The search summary is not the file history. Limit extra calls and concurrency
  // even when an entire page consists of client-only projects.
  const pending = data.flatMap((project, i) => {
    const match = matches[i];
    if (match && (!project.mainFileId || match.file.id === project.mainFileId)) return [];
    if (skipHistory || (enough() && i >= 8)) return [];
    return [{ project, i }];
  }).slice(0, 8);
  let lookupError: unknown;
  for (let start = 0; start < pending.length; start += 3) {
    await Promise.all(pending.slice(start, start + 3).map(async ({ project, i }) => {
      const main = project.latestFiles?.find((f) => f.id === project.mainFileId);
      // Another loader may only be available on an older Minecraft release.
      // Narrow the history to the main release only when its loader is unknown.
      const needsLoader = main && packCandidate(main, project.id) && !pickPack([main], project.id, undefined, undefined, project);
      const version = minecraftVersion ?? (needsLoader ? gameVersion(main) : undefined);
      const hint = loader ?? uniqueLoader(project, version);
      try {
        const files = await packFiles(project.id, hint, version);
        const match = pickPack(files, project.id, hint, version, project, Boolean(hint && version));
        if (match && (!matches[i] || match.file.id === project.mainFileId)) matches[i] = match;
      } catch (error) {
        // A removed project must not hide valid packs returned by the same search.
        if ((error as { statusCode?: number }).statusCode !== 404) lookupError ??= error;
      }
    }));
    if (lookupError || enough()) break;
  }
  if (lookupError && !matches.some(Boolean)) throw lookupError;
  return data.flatMap((project, i) => {
    const match = matches[i];
    if (!match) return [];
    const recommendation = recommendedResources(project, match.file);
    return [{
      ...projectInfo(project, kind), software: match.software, minecraftVersion: match.version,
      mainFileId: match.file.id, recommendedMemoryMb: recommendation.memoryMb, recommendedDiskMb: recommendation.diskMb,
    }];
  });
}

function projectInfo(project: ApiProject, kind: ContentKind): CurseForgeProject {
  return {
    id: project.id, slug: project.slug, title: project.name, description: project.summary,
    author: project.authors[0]?.name ?? 'CurseForge', iconUrl: project.logo?.thumbnailUrl,
    downloads: project.downloadCount, updatedAt: project.dateModified, projectType: kind,
    categories: project.categories?.map((category) => category.name) ?? [],
  };
}

function uniqueLoader(project: ApiProject, version?: string) {
  const known = loaderNames.filter((name) => project.latestFilesIndexes?.some((entry) =>
    (!version || entry.gameVersion === version) && entry.modLoader === loaders[name]));
  return known.length === 1 ? known[0] : undefined;
}

function packCandidate(file: ApiFile, projectId: number) {
  return file.modId === projectId && file.isAvailable !== false && !file.isServerPack && file.fileName.toLowerCase().endsWith('.zip')
    && Number.isSafeInteger(file.serverPackFileId) && (file.serverPackFileId ?? 0) > 0;
}

function versionTags(file: ApiFile) {
  return [...(file.gameVersions ?? []), ...(file.sortableGameVersions ?? []).map((item) => item.gameVersion || item.gameVersionName || '')];
}

function gameVersion(file: ApiFile) {
  return versionTags(file).find((tag) => /^\d+\.\d+(?:\.\d+)?$/.test(tag));
}

function pickPack(files: ApiFile[], projectId: number, loader?: Loader, version?: string, project?: ApiProject, filtered = false) {
  const candidates = files.flatMap((file) => {
    if (!packCandidate(file, projectId)) return [];
    const index = project?.latestFilesIndexes?.filter((item) => item.fileId === file.id) ?? [];
    const versions = [...versionTags(file), ...index.map((item) => item.gameVersion)];
    const mc = version ? versions.find((tag) => tag === version) : gameVersion(file) ?? index[0]?.gameVersion;
    if (!mc) return [];
    const tags = versions.map((tag) => tag.toUpperCase());
    const supported = loaderNames.filter((name) => tags.includes(name) || index.some((item) => item.modLoader === loaders[name] && item.gameVersion === mc));
    if (!supported.length && filtered && loader && !index.some((item) => item.gameVersion === mc && item.modLoader)
      && !tags.some((tag) => ['QUILT', 'RIFT', 'LITELOADER'].includes(tag))) {
      // Only trust an untagged release when returned by the loader-filtered files endpoint.
      supported.push(loader);
    }
    const software = loader ? supported.find((name) => name === loader) : supported[0];
    return software ? [{ file, software, version: mc }] : [];
  });
  return candidates.find(({ file }) => file.id === project?.mainFileId)
    ?? candidates.find(({ file }) => file.releaseType === 1) ?? candidates[0];
}

async function packFiles(projectId: number, loader?: Loader, version?: string) {
  const params = new URLSearchParams({ pageSize: '50' });
  if (version) params.set('gameVersion', version);
  if (loader) params.set('modLoaderType', String(loaders[loader]));
  const result = await request<{ data: ApiFile[] }>(`/mods/${projectId}/files?${params}`);
  return result.data;
}

function recommendedResources(project: ApiProject, file: ApiFile) {
  const categories = project.categories?.map((category) => category.name.toLowerCase()) ?? [];
  const sizeMb = file.fileLength / 1024 / 1024;
  if (categories.includes('extra large') || sizeMb >= 150) return { memoryMb: 10240, diskMb: 32768 };
  if (sizeMb >= 75) return { memoryMb: 8192, diskMb: 24576 };
  return { memoryMb: 6144, diskMb: 16384 };
}

export async function resolveCurseForgeFiles(server: SoftwareContext, kind: 'plugin' | 'mod', projectId: number, minecraftVersion?: string) {
  assertKind(server, kind);
  const first = await compatibleJar(server, kind, projectId, minecraftVersion);
  if (!first) throw httpError(404, `Aucun fichier CurseForge compatible${minecraftVersion ? ` avec Minecraft ${minecraftVersion}` : ''}.`);
  const resolved: CurseForgeFile[] = [];
  const visited = new Set<number>();
  await resolveWithDependencies(first, server, kind, minecraftVersion, resolved, visited);
  return resolved;
}

export async function resolveCurseForgeModpack(server: SoftwareContext, projectId: number, slug: string, minecraftVersion?: string, mainFileId?: number) {
  assertKind(server, 'modpack');
  if (!/^[a-z0-9-]{2,100}$/i.test(slug)) throw httpError(400, 'Slug CurseForge invalide.');
  if (!Number.isSafeInteger(projectId) || projectId < 1) throw httpError(400, 'Projet CurseForge invalide.');
  const loader = loaderNames.find((name) => name === server.software);
  const files = await packFiles(projectId, loader, minecraftVersion);
  const selected = mainFileId === undefined ? files : files.filter((f) => f.id === mainFileId);
  const match = pickPack(selected, projectId, loader, minecraftVersion, undefined, Boolean(minecraftVersion));
  if (!match) throw httpError(404, `Aucun server pack CurseForge compatible${minecraftVersion ? ` avec Minecraft ${minecraftVersion}` : ''} et ce loader. Relancez la recherche.`);
  const { file } = match;
  const result = await request<{ data: ApiFile }>(`/mods/${projectId}/files/${file.serverPackFileId}`);
  const serverPack = result.data;
  if (serverPack.modId !== projectId || serverPack.id !== file.serverPackFileId || serverPack.isAvailable === false
    || !serverPack.isServerPack || (serverPack.parentProjectFileId && serverPack.parentProjectFileId !== file.id)
    || !serverPack.fileName.toLowerCase().endsWith('.zip')) {
    throw httpError(409, 'Le fichier serveur CurseForge est absent ou n’est pas une archive ZIP compatible.');
  }
  return {
    ...await downloadable(serverPack),
    mainFileId: file.id,
    mainFilename: file.fileName,
    minecraftVersion: match.version,
    slug,
  };
}

async function resolveWithDependencies(file: ApiFile, server: SoftwareContext, kind: 'plugin' | 'mod', minecraftVersion: string | undefined, resolved: CurseForgeFile[], visited: Set<number>) {
  if (visited.has(file.modId)) return;
  if (visited.size >= 25) throw httpError(400, 'La chaîne de dépendances dépasse la limite de sécurité.');
  visited.add(file.modId);
  resolved.push(await downloadable(file));
  for (const dependency of file.dependencies.filter((item) => item.relationType === 3)) {
    const dependencyFile = await compatibleJar(server, kind, dependency.modId, minecraftVersion);
    if (dependencyFile) await resolveWithDependencies(dependencyFile, server, kind, minecraftVersion, resolved, visited);
  }
}

async function compatibleJar(server: SoftwareContext, kind: 'plugin' | 'mod', projectId: number, minecraftVersion: string | undefined) {
  if (!Number.isSafeInteger(projectId) || projectId < 1) throw httpError(400, 'Projet CurseForge invalide.');
  const params = new URLSearchParams({ pageSize: '50' });
  if (minecraftVersion) params.set('gameVersion', minecraftVersion);
  const loader = loaderNames.find((name) => name === server.software);
  if (loader && kind !== 'plugin') params.set('modLoaderType', String(loaders[loader]));
  const result = await request<{ data: ApiFile[] }>(`/mods/${projectId}/files?${params}`);
  const candidates = result.data.filter((file) => file.fileName.toLowerCase().endsWith('.jar'));
  return candidates.find((file) => file.releaseType === 1) ?? candidates[0];
}

async function downloadable(file: ApiFile): Promise<CurseForgeFile> {
  const sha1 = file.hashes.find((hash) => hash.algo === 1);
  const md5 = file.hashes.find((hash) => hash.algo === 2);
  const hash = sha1 ?? md5;
  if (!hash) throw httpError(404, `${file.fileName} ne fournit aucune empreinte vérifiable.`);
  let url = file.downloadUrl;
  if (!url) {
    const result = await request<{ data?: string }>(`/mods/${file.modId}/files/${file.id}/download-url`);
    url = result.data;
  }
  if (!url) throw httpError(409, `${file.fileName} interdit le téléchargement par des applications tierces.`);
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !allowedCdnHost(parsed.hostname)) throw httpError(400, 'La source du fichier CurseForge n’est pas autorisée.');
  return {
    projectId: file.modId, fileId: file.id, displayName: file.displayName, url, filename: file.fileName,
    hash: hash.value, algorithm: hash.algo === 1 ? 'sha1' : 'md5', size: file.fileLength,
  };
}

function assertKind(server: SoftwareContext, kind: ContentKind) {
  if (!allowedKinds(server).includes(kind)) throw httpError(400, `${kind === 'plugin' ? 'Les plugins' : 'Ce contenu'} ne sont pas compatibles avec ${server.software}.`);
}

function allowedCdnHost(hostname: string) {
  return hostname === 'media.forgecdn.net' || hostname === 'mediafilez.forgecdn.net' || hostname === 'edge.forgecdn.net' || hostname.endsWith('.forgecdn.net');
}

async function request<T>(route: string): Promise<T> {
  const key = apiKey();
  if (!key) throw httpError(503, 'Ajoutez CURSEFORGE_API_KEY dans le fichier .env pour activer le catalogue CurseForge.');
  const response = await fetch(`${API}${route}`, { headers: { 'x-api-key': key, Accept: 'application/json', 'User-Agent': 'Padock/1.0.0' }, signal: AbortSignal.timeout(12_000), redirect: 'error' })
    .catch(() => { throw httpError(502, 'Impossible de joindre CurseForge. Réessayez dans quelques instants.'); });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw httpError(503, `Accès refusé par CurseForge (HTTP ${response.status}). Vérifiez la clé CURSEFORGE_API_KEY du service padock et ses autorisations, puis redéployez le panel.`);
    if (response.status === 429) throw httpError(429, 'Limite de requêtes CurseForge atteinte. Réessayez dans quelques instants.');
    throw httpError(response.status === 404 ? 404 : 502, `CurseForge a répondu HTTP ${response.status}.`);
  }
  return await response.json().catch(() => { throw httpError(502, 'Réponse de CurseForge illisible. Réessayez plus tard.'); }) as T;
}

function httpError(statusCode: number, message: string) { return Object.assign(new Error(message), { statusCode }); }
