import { FormEvent, KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type CurseForgeProject, type GatewayStatus, type NetworkAllocation, type NodeRecord, type Server, type ServerTemplate, type SteamGamePreset } from '../api';

type Platform = Server['platform'];
type MinecraftSoftware = Exclude<Server['software'], 'STEAMCMD' | 'SIXM' | 'FASTERMP'>;
const moddedSoftware: MinecraftSoftware[] = ['FABRIC', 'FORGE', 'NEOFORGE'];

export function CreateServer({ onImported, gateway, servers, nodes, users, busy, submitError, onClose, onSubmit }: { onImported?: (server: Server) => void; gateway: GatewayStatus; servers: Server[]; nodes: NodeRecord[]; users: Array<{ id: string; username: string; email?: string }>; busy: boolean; submitError?: string; onClose: () => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void }) {
  const gatewayReady = gateway.enabled && gateway.configured && Boolean(gateway.baseDomain);
  const [platform, setPlatform] = useState<Platform>('minecraft');
  const [name, setName] = useState('');
  const [publishDomain, setPublishDomain] = useState(gatewayReady);
  const [subdomain, setSubdomain] = useState('');
  const [subdomainEdited, setSubdomainEdited] = useState(false);
  const [software, setSoftware] = useState<MinecraftSoftware>('PAPER');
  const [optimizationProfile, setOptimizationProfile] = useState('balanced');
  const [version, setVersion] = useState('LATEST');
  const [nodeId, setNodeId] = useState(nodes.find((node) => node.online && !node.maintenance)?.id ?? nodes.find((node) => !node.maintenance)?.id ?? '');
  const [allocations, setAllocations] = useState<NetworkAllocation[]>([]);
  const [allocationId, setAllocationId] = useState('');
  const [allocationsLoading, setAllocationsLoading] = useState(false);
  const [allocationError, setAllocationError] = useState('');
  const [memoryMb, setMemoryMb] = useState(4096);
  const [cpuPercent, setCpuPercent] = useState(200);
  const [diskMb, setDiskMb] = useState(10240);
  const [templates, setTemplates] = useState<ServerTemplate[]>([]);
  const [steamGames, setSteamGames] = useState<SteamGamePreset[]>([]);
  const [steamGameId, setSteamGameId] = useState('');
  const [withModpack, setWithModpack] = useState(false);
  const [query, setQuery] = useState('');
  const [projects, setProjects] = useState<CurseForgeProject[]>([]);
  const [selected, setSelected] = useState<CurseForgeProject>();
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [configured, setConfigured] = useState(true);
  const [catalogError, setCatalogError] = useState('');
  const [searchLoader, setSearchLoader] = useState('AUTO');
  const pendingSearch = useRef<AbortController | null>(null);
  const searchTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    void Promise.all([
      api<ServerTemplate[]>('/api/templates').then(setTemplates),
      api<SteamGamePreset[]>('/api/steam/games').then((games) => { setSteamGames(games); setSteamGameId((current) => current || games[0]?.id || ''); }),
    ]).catch(() => undefined);
  }, []);

  useEffect(() => {
    let active = true;
    setAllocations([]); setAllocationId(''); setAllocationError('');
    if (!nodeId) return () => { active = false; };
    setAllocationsLoading(true);
    api<NetworkAllocation[]>(`/api/nodes/${nodeId}/allocations/available`)
      .then((items) => {
        if (!active) return;
        setAllocations(items);
        if (!items.length) setAllocationError('Ce nœud ne possède aucune allocation réseau libre. Ajoutez des ports depuis la page Nœuds.');
      })
      .catch((error) => { if (active) setAllocationError((error as Error).message); })
      .finally(() => { if (active) setAllocationsLoading(false); });
    return () => { active = false; };
  }, [nodeId]);

  const steamGame = steamGames.find((game) => game.id === steamGameId);
  const compatibleAllocations = useMemo(
    () => platform === 'steamcmd' && steamGame ? steamBaseAllocations(allocations, steamGame) : allocations,
    [allocations, platform, steamGame],
  );

  useEffect(() => {
    if (!compatibleAllocations.some((item) => item.id === allocationId)) {
      const preferred = platform === 'sixm' || platform === 'fastermp' ? compatibleAllocations.find((item) => item.port === (platform === 'fastermp' ? 30120 : 30122)) : undefined;
      setAllocationId(preferred?.id ?? compatibleAllocations[0]?.id ?? '');
    }
    if (!allocationsLoading && allocations.length && !compatibleAllocations.length) {
      setAllocationError(platform === 'steamcmd' && steamGame ? `${steamGame.name} nécessite ${steamGame.requiredAllocations} allocation(s) contiguë(s). Ajoutez une plage de ports libres sur ce nœud.` : '');
    } else if (compatibleAllocations.length) setAllocationError('');
  }, [allocationId, allocations.length, allocationsLoading, compatibleAllocations, platform, steamGame]);

  function resetCatalog() {
    window.clearTimeout(searchTimer.current);
    pendingSearch.current?.abort();
    setProjects([]); setSelected(undefined); setSearched(false); setCatalogError(''); setConfigured(true); setLoading(false);
  }
  function changeName(value: string) {
    setName(value);
    if (!subdomainEdited) setSubdomain(toSubdomain(value));
  }
  function changePlatform(value: Platform) {
    if (value === platform) return;
    setPlatform(value); setAllocationId(''); resetCatalog();
    if (value === 'sixm' || value === 'fastermp') {
      setPublishDomain(false); setWithModpack(false);
      setMemoryMb(2048); setCpuPercent(200); setDiskMb(5120);
    } else if (value === 'steamcmd') {
      setPublishDomain(false); setWithModpack(false);
      const game = steamGame ?? steamGames[0];
      if (game) applySteamRecommendation(game);
    } else {
      setPublishDomain(gatewayReady);
      setMemoryMb(4096); setCpuPercent(200); setDiskMb(10240);
    }
  }
  function changeSoftware(value: MinecraftSoftware) {
    setSoftware(value); resetCatalog();
    if (value === 'CUSTOM') { setWithModpack(false); setVersion('CUSTOM'); }
    else if (version === 'CUSTOM') setVersion('LATEST');
  }
  function changeVersion(value: string) { setVersion(value); resetCatalog(); }
  function changeSteamGame(id: string) {
    setSteamGameId(id); setAllocationId('');
    const game = steamGames.find((item) => item.id === id);
    if (game) applySteamRecommendation(game);
  }
  function applySteamRecommendation(game: SteamGamePreset) {
    setMemoryMb(game.recommendedMemoryMb);
    setCpuPercent(game.recommendedCpuPercent);
    setDiskMb(game.recommendedDiskMb);
  }
  function toggleModpack(enabled: boolean) {
    setWithModpack(enabled); resetCatalog();
    if (enabled) {
      setSearchLoader(moddedSoftware.includes(software) ? software : 'AUTO');
      setMemoryMb((value) => Math.max(value, 6144));
      setCpuPercent((value) => Math.max(value, 200));
      setDiskMb((value) => Math.max(value, 16384));
    }
  }
  function applyTemplate(id: string) {
    const template = templates.find((item) => item.id === id);
    if (!template || template.software === 'STEAMCMD' || template.software === 'SIXM' || template.software === 'FASTERMP') return;
    setPlatform('minecraft'); setSoftware(template.software); setVersion(template.version);
    setMemoryMb(template.memoryMb); setCpuPercent(template.cpuPercent); setDiskMb(template.diskMb);
    setWithModpack(false); resetCatalog();
  }
  function applyRecommendation(project = selected) {
    if (!project) return;
    if (project.recommendedMemoryMb) setMemoryMb(project.recommendedMemoryMb);
    if (project.recommendedDiskMb) setDiskMb(project.recommendedDiskMb);
  }
  function chooseProject(project: CurseForgeProject) { setSelected(project); applyRecommendation(project); }

  const searchCatalog = useCallback(async () => {
    if (platform !== 'minecraft' || !withModpack) return;
    window.clearTimeout(searchTimer.current);
    pendingSearch.current?.abort();
    const request = new AbortController();
    pendingSearch.current = request;
    setLoading(true); setSearched(false); setCatalogError(''); setSelected(undefined); setProjects([]); setConfigured(true);
    try {
      const params = new URLSearchParams({ software: searchLoader, version: version.trim() || 'LATEST', query: query.trim() });
      const result = await api<{ configured: boolean; projects: CurseForgeProject[] }>(`/api/curseforge/modpacks?${params}`, { signal: request.signal });
      if (request.signal.aborted) return;
      if (!Array.isArray(result.projects)) throw new Error('Le catalogue CurseForge a renvoyé une réponse invalide.');
      setConfigured(result.configured); setProjects(result.projects); setSearched(true);
    } catch (error) {
      if (!request.signal.aborted) setCatalogError((error as Error).message);
    } finally { if (!request.signal.aborted) setLoading(false); }
  }, [platform, withModpack, searchLoader, version, query]);

  useEffect(() => {
    if (platform !== 'minecraft' || !withModpack) return;
    searchTimer.current = window.setTimeout(() => void searchCatalog(), query ? 450 : 250);
    return () => { window.clearTimeout(searchTimer.current); pendingSearch.current?.abort(); };
  }, [platform, withModpack, query, searchCatalog]);
  function searchOnEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return;
    event.preventDefault(); void searchCatalog();
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    if (!selectedNode?.online || selectedNode.maintenance || exceedsConfiguredCapacity) { event.preventDefault(); return; }
    if (platform === 'minecraft' && withModpack && !selected) { event.preventDefault(); setCatalogError('Choisissez un modpack avant de créer le serveur.'); return; }
    if (platform === 'minecraft' && publishDomain && !subdomain) { event.preventDefault(); setCatalogError('Choisissez un sous-domaine pour l’adresse de connexion.'); return; }
    if (platform === 'steamcmd' && !steamGame) { event.preventDefault(); setAllocationError('Choisissez un jeu SteamCMD.'); return; }
    if (gameUnavailable) { event.preventDefault(); return; }
    if (!allocationId) { event.preventDefault(); setAllocationError('Choisissez une allocation réseau compatible avant de créer le serveur.'); return; }
    onSubmit(event);
  }

  const selectedNode = nodes.find((node) => node.id === nodeId);
  const gameUnavailable = (platform === 'sixm' || platform === 'fastermp') && !selectedNode?.health?.[platform]?.ready;
  const nodeMemoryMb = selectedNode?.maxMemoryMb ?? (selectedNode?.health ? Math.floor(selectedNode.health.memory.total / 1024 / 1024) : 0);
  const allocatedMemoryMb = servers.filter((server) => server.nodeId === nodeId).reduce((total, server) => total + server.memoryMb, 0);
  const exceedsNodeCapacity = Boolean(nodeMemoryMb && allocatedMemoryMb + memoryMb > nodeMemoryMb);
  const allocatedDiskMb = servers.filter((server) => server.nodeId === nodeId).reduce((total, server) => total + server.diskMb, 0);
  const exceedsDiskCapacity = Boolean(selectedNode?.maxDiskMb && allocatedDiskMb + diskMb > selectedNode.maxDiskMb);
  const exceedsConfiguredCapacity = Boolean(selectedNode?.maxMemoryMb && allocatedMemoryMb + memoryMb > selectedNode.maxMemoryMb) || exceedsDiskCapacity;
  const recommendedCpu = platform === 'steamcmd' ? steamGame?.recommendedCpuPercent ?? 200 : 200;
  const cpuWarning = cpuPercent < recommendedCpu;
  const steamResourceWarning = platform === 'steamcmd' && steamGame && (memoryMb < steamGame.recommendedMemoryMb || diskMb < steamGame.recommendedDiskMb || cpuWarning);
  const belowRecommendation = Boolean(selected && ((selected.recommendedMemoryMb ?? 0) > memoryMb || (selected.recommendedDiskMb ?? 0) > diskMb));

  return <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <form className="modal create-server-modal" onSubmit={submit}>
      <div className="modal-head"><div><p className="eyebrow">NOUVELLE INSTANCE</p><h2>Créer un serveur de jeu</h2></div><button type="button" className="close" onClick={onClose} disabled={busy}>×</button></div>
      {submitError && <div className="alert create-error" role="alert">{submitError}</div>}

      <div className="platform-picker">
        <button type="button" className={platform === 'minecraft' ? 'active' : ''} onClick={() => changePlatform('minecraft')}><span>▧</span><strong>Minecraft</strong><small>Vanilla, Paper, Fabric, Forge et modpacks</small></button>
        <button type="button" className={platform === 'steamcmd' ? 'active' : ''} onClick={() => changePlatform('steamcmd')}><span>◉</span><strong>SteamCMD</strong><small>Installation automatique de serveurs dédiés Steam</small></button>
        <button type="button" className={platform === 'fastermp' ? 'active' : ''} onClick={() => changePlatform('fastermp')}><span>F</span><strong>FasterMP</strong><small>Ancien SixM · UDP 30120</small></button>
        <button type="button" className={platform === 'sixm' ? 'active' : ''} onClick={() => changePlatform('sixm')}><span>VI</span><strong>SixM</strong><small>sixm.win · TCP 30122</small></button>
      </div>
      <input type="hidden" name="platform" value={platform}/>
      <input type="hidden" name="optimizationProfile" value={platform === 'minecraft' && software !== 'CUSTOM' ? optimizationProfile : 'manual'}/>

      {platform === 'minecraft' && templates.length > 0 && <label>Modèle de configuration<select defaultValue="" onChange={(event) => applyTemplate(event.target.value)}><option value="">Configuration personnalisée</option>{templates.filter((template) => template.software !== 'STEAMCMD' && template.software !== 'SIXM' && template.software !== 'FASTERMP').map((template) => <option key={template.id} value={template.id}>{template.name} — {template.software} {template.version}</option>)}</select><small>Préremplit le logiciel, la version et les ressources.</small></label>}
      <div className="form-row">
        <label>Nom du serveur<input name="name" required minLength={2} maxLength={40} placeholder={platform !== 'minecraft' ? 'Serveur communautaire' : 'Survie entre amis'} value={name} onChange={(event) => changeName(event.target.value)} autoFocus /></label>
        <label>Nœud Linux<select name="nodeId" value={nodeId} onChange={(event) => setNodeId(event.target.value)} required>{nodes.map((node) => <option key={node.id} value={node.id} disabled={!node.online || node.maintenance}>{node.name} — {node.location}{!node.online ? ' (hors ligne)' : node.maintenance ? ' (maintenance)' : ''}</option>)}</select></label>
      </div>
      <label>Propriétaire<select name="ownerId" required>{users.map((user) => <option key={user.id} value={user.id}>{user.username}{user.email ? ` — ${user.email}` : ''}</option>)}</select></label>

      {platform === 'minecraft' && (gatewayReady ? <section className="gateway-create-card">
        <label className="gateway-toggle"><input type="checkbox" checked={publishDomain} onChange={(event) => setPublishDomain(event.target.checked)} /><span><strong>Créer une adresse de connexion sans port</strong><small>La passerelle acheminera les joueurs vers ce serveur via le port Minecraft standard.</small></span></label>
        {publishDomain && <label className="domain-label">Sous-domaine<div className="domain-input"><input name="subdomain" required minLength={1} maxLength={63} pattern="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?" value={subdomain} onChange={(event) => { setSubdomainEdited(true); setSubdomain(toSubdomain(event.target.value)); }} /><span>.{gateway.baseDomain}</span></div><small>Les joueurs utiliseront <strong>{subdomain || 'serveur'}.{gateway.baseDomain}</strong>, sans ajouter de port.</small></label>}
      </section> : <div className="modpack-warning">La passerelle de domaines Minecraft n’est pas activée. Ce serveur utilisera encore une adresse avec port.</div>)}

      {platform === 'minecraft' ? <>
        <div className="form-row">
          {withModpack ? <>
            <label>Loader du modpack<select value={searchLoader} onChange={(event) => { resetCatalog(); setSearchLoader(event.target.value); }}>
              <option value="AUTO">Automatique · tous les loaders</option>
              <option value="FORGE">Forge</option><option value="FABRIC">Fabric</option><option value="NEOFORGE">NeoForge</option>
            </select></label>
            <input type="hidden" name="software" value={selected?.software ?? ''} />
            <input type="hidden" name="version" value={selected?.minecraftVersion ?? ''} />
          </> : <label>Logiciel<select name="software" value={software} onChange={(event) => changeSoftware(event.target.value as MinecraftSoftware)}><option>PAPER</option><option>VANILLA</option><option>PURPUR</option><option>FABRIC</option><option>FORGE</option><option>NEOFORGE</option><option value="CUSTOM">Jar personnalisé</option></select></label>}
          {software === 'CUSTOM'
            ? <><label>Jar du serveur<span className="readonly-field">Choisi après la création</span><small>Importez vos fichiers (dont le jar) puis définissez-le comme jar du serveur dans le gestionnaire de fichiers.</small></label><input type="hidden" name="version" value="CUSTOM" /></>
            : <label>{withModpack ? 'Filtrer par version Minecraft' : 'Version Minecraft'}<input name={withModpack ? undefined : 'version'} value={version} onChange={(event) => changeVersion(event.target.value)} placeholder={withModpack ? 'Toutes les versions' : 'LATEST'} maxLength={30} required={!withModpack} /></label>}
        </div>
        <label className="modpack-toggle"><input type="checkbox" checked={withModpack} disabled={software === 'CUSTOM'} onChange={(event) => toggleModpack(event.target.checked)} /><span><strong>Installer directement un modpack CurseForge</strong><small>Padock téléchargera et appliquera le server pack officiel fourni par l’auteur.</small></span></label>
      </> : platform === 'fastermp' ? <>
        <input type="hidden" name="software" value="FASTERMP"/><input type="hidden" name="version" value="p11.200"/>
        <section className="steam-game-picker">
          <strong>FasterMP · p11.200 · Mode amis</strong>
          <p className="hint">Utilise un port UDP, de préférence 30120. Le serveur ne figure pas dans l’annuaire public. Le client sixm.win n’est pas compatible.</p>
          {gameUnavailable ? <div className="modpack-warning" role="alert">FasterMP nécessite un agent Padock à jour sous Linux x86-64.</div>
            : onImported && <FastermpImports key={nodeId} nodeId={nodeId} onImported={onImported} />}
        </section>
      </> : platform === 'sixm' ? <>
        <input type="hidden" name="software" value="SIXM"/><input type="hidden" name="version" value="sixm.win"/>
        <section className="steam-game-picker">
          <strong>SixM · sixm.win</strong>
          <p className="hint">Une allocation TCP par serveur. Le port 30122 est proposé en priorité. Le premier démarrage télécharge la version Linux de sixm.win et crée une nouvelle identité TLS. Les sauvegardes FasterMP ne sont pas compatibles.</p>
          {gameUnavailable && <div className="modpack-warning" role="alert">{selectedNode?.health?.sixm?.message ?? 'Mettez à jour l’agent Padock sur ce nœud pour activer SixM.'}</div>}
        </section>
      </> : <>
        <input type="hidden" name="software" value="STEAMCMD"/><input type="hidden" name="version" value="latest"/><input type="hidden" name="steamGameId" value={steamGameId}/>
        <section className="steam-game-picker">
          <div className="picker-head"><div><strong>Jeu à installer avec SteamCMD</strong><small>Mise à jour vérifiée à chaque démarrage</small></div></div>
          <div className="steam-game-grid">{steamGames.map((game) => <button type="button" key={game.id} className={steamGameId === game.id ? 'active' : ''} onClick={() => changeSteamGame(game.id)}><span>◉</span><div><strong>{game.name}</strong><small>App ID {game.appId} · {game.requiredAllocations} port{game.requiredAllocations > 1 ? 's' : ''}</small><p>{game.description}</p></div></button>)}</div>
          {steamGame && <div className="steam-runtime-summary"><div><strong>Réseau du conteneur</strong><span>{steamGame.ports.map((port) => `${port.name} ${port.internalPort}/${port.protocol.toUpperCase()}`).join(' · ')}</span></div><div><strong>Ressources recommandées</strong><span>{formatMegabytes(steamGame.recommendedMemoryMb)} RAM · {steamGame.recommendedCpuPercent} % CPU · {formatMegabytes(steamGame.recommendedDiskMb)} disque</span></div></div>}
          {steamGameId === 'bo3-zombies-moon' && <div className="modpack-warning">Padock installe BO3 dédié, T7x et la configuration Moon. Avant le premier démarrage, importez les fichiers Zombies Chronicles depuis votre copie Steam de BO3 par SFTP dans server/UnrankedServer/zone.</div>}
        </section>
      </>}

      {platform === 'minecraft' && withModpack && <section className="create-modpack-picker">
        <div className="picker-head"><div><strong>{query.trim() ? 'Résultats CurseForge' : 'Modpacks populaires'}</strong><small>{searchLoader === 'AUTO' ? 'Forge, Fabric et NeoForge' : searchLoader} · {!version.trim() || version.trim().toUpperCase() === 'LATEST' ? 'Toutes les versions' : version}</small></div>{selected && <span className="selected-pack">✓ {selected.title}</span>}</div>
        {!configured && <div className="modpack-warning" role="alert">La clé CURSEFORGE_API_KEY n’est pas configurée sur le service padock.</div>}
        {catalogError && <div className="alert" role="alert">{catalogError}</div>}
        <div className="modpack-search"><input value={query} onChange={(event) => { resetCatalog(); setQuery(event.target.value); }} onKeyDown={searchOnEnter} aria-label="Rechercher un modpack CurseForge" maxLength={100} placeholder="Rechercher All the Mods, Better MC…" /><button type="button" className="secondary" onClick={() => void searchCatalog()} disabled={loading}>{loading ? 'Recherche…' : 'Rechercher'}</button></div>
        <div className="modpack-results" aria-live="polite">
          {!searched && !catalogError && <p role="status">Recherche des packs serveur sur CurseForge…</p>}
          {projects.map((project) => <button type="button" key={project.id} className={selected?.id === project.id ? 'modpack-result active' : 'modpack-result'} aria-label={`Sélectionner ${project.title}`} aria-pressed={selected?.id === project.id} onClick={() => chooseProject(project)}>
            {project.iconUrl ? <img src={project.iconUrl} alt="" loading="lazy" /> : <span className="extension-placeholder">◆</span>}
            <span><strong>{project.title}</strong><small>par {project.author} · {formatDownloads(project.downloads)} téléchargements</small><em>{project.description}</em><i className="pack-compat">{project.software} · MC {project.minecraftVersion} · {formatMegabytes(project.recommendedMemoryMb ?? 6144)} RAM</i></span>
            <b>{selected?.id === project.id ? 'Sélectionné' : 'Choisir'}</b>
          </button>)}
          {searched && !loading && !catalogError && !projects.length && configured && <p>Aucun pack serveur officiel trouvé. Essayez un autre nom, le loader automatique ou la version LATEST.</p>}
        </div>
        <p className="picker-hint">Le catalogue masque automatiquement les modpacks sans server pack ZIP officiel. L’archive est téléchargée et vérifiée avant la création du conteneur.</p>
        {version.toUpperCase() === 'LATEST' && <p className="picker-hint">Conseil : indiquez une version Minecraft précise pour filtrer les packs compatibles.</p>}
        {selected && <div className={`resource-recommendation ${belowRecommendation ? 'warning' : ''}`}><div><strong>{belowRecommendation ? 'Ressources inférieures à la recommandation' : 'Configuration recommandée appliquée'}</strong><span>{selected.software} · {selected.minecraftVersion ? `Minecraft ${selected.minecraftVersion} · ` : ''}{formatMegabytes(selected.recommendedMemoryMb ?? memoryMb)} RAM · {formatMegabytes(selected.recommendedDiskMb ?? diskMb)} disque</span></div><button type="button" className="secondary compact" disabled={!belowRecommendation} onClick={() => applyRecommendation()}>{belowRecommendation ? 'Appliquer' : 'Appliquée'}</button></div>}
        <input type="hidden" name="modpackProjectId" value={selected?.id ?? ''} />
        <input type="hidden" name="modpackMainFileId" value={selected?.mainFileId ?? ''} />
        <input type="hidden" name="modpackSlug" value={selected?.slug ?? ''} />
      </section>}

      {platform === 'minecraft' && software !== 'CUSTOM' && <section className="steam-game-picker"><label>Optimisation Minecraft<select value={optimizationProfile} onChange={(event) => setOptimizationProfile(event.target.value)}><option value="balanced">Équilibré — réglages adaptés aux ressources</option><option value="low-load">Charge réduite — distances plus courtes</option><option value="manual">Manuel — réglages du serveur ou du pack</option></select></label><p className="hint">{optimizationProfile === 'manual' ? 'Padock ne force pas les distances du serveur.' : 'Padock calcule les distances selon le logiciel, la RAM et la limite CPU, puis les applique à chaque démarrage. Une simulation plus courte réduit la zone active autour des joueurs et peut arrêter les fermes éloignées.'}</p><p className="hint">Aucun mod n’est ajouté, aucune machine n’est supprimée. Les chunks forcés par un mod peuvent rester actifs. Une machine qui dépasse le budget de tick nécessite un diagnostic spécifique.</p></section>}
      <div className="form-row">
        <label>Mémoire (Mo)<input name="memoryMb" type="number" min="1024" max="65536" step="512" value={memoryMb} onChange={(event) => setMemoryMb(Number(event.target.value))} required /></label>
        <label>{platform === 'steamcmd' ? 'Plage réseau externe' : platform === 'minecraft' && gatewayReady ? 'Port interne' : 'Allocation réseau'}<select name="allocationId" value={allocationId} onChange={(event) => setAllocationId(event.target.value)} required disabled={allocationsLoading || !compatibleAllocations.length}><option value="">{allocationsLoading ? 'Chargement des ports…' : 'Aucun port compatible'}</option>{compatibleAllocations.map((allocation) => <option value={allocation.id} key={allocation.id}>{platform === 'steamcmd' && steamGame ? steamAllocationLabel(allocation, steamGame) : allocationLabel(allocation)}</option>)}</select><small>{platform === 'steamcmd' ? 'Padock réserve automatiquement tous les ports nécessaires au jeu.' : platform === 'minecraft' && gatewayReady ? 'Choisi dans la plage du nœud et masqué aux joueurs par la passerelle.' : 'Seuls les ports libres configurés sur le nœud sont proposés.'}</small></label>
      </div>
      {allocationError && <div className="modpack-warning">{allocationError}</div>}
      <div className="form-row">
        <label>CPU (%)<input name="cpuPercent" type="number" min="10" max="1600" value={cpuPercent} onChange={(event) => setCpuPercent(Number(event.target.value))} required /><small>100 % = un cœur logique. Limite choisie : {(cpuPercent / 100).toFixed(1)} cœur(s), sans réservation exclusive.</small></label>
        <label>Disque (Mo)<input name="diskMb" type="number" min="1024" max="1048576" step="1024" value={diskMb} onChange={(event) => setDiskMb(Number(event.target.value))} required /></label>
      </div>
      {exceedsNodeCapacity && <div className="modpack-warning">Attention : {formatMegabytes(allocatedMemoryMb)} sont déjà alloués sur {formatMegabytes(nodeMemoryMb)}. Cette nouvelle instance dépasserait la capacité mémoire du nœud.</div>}
      {exceedsDiskCapacity && <div className="modpack-warning" role="alert">Quota disque du nœud dépassé : {formatMegabytes(allocatedDiskMb + diskMb)} demandés pour {formatMegabytes(selectedNode!.maxDiskMb!)} disponibles dans sa configuration.</div>}
      {cpuWarning && <div className="modpack-warning">Une limite CPU basse peut ralentir le démarrage et provoquer des saccades. Point de départ conseillé : {recommendedCpu} %, à adapter au processeur et à la charge du nœud.</div>}
      {steamResourceWarning && <div className="resource-recommendation warning"><div><strong>Ressources inférieures au profil {steamGame.name}</strong><span>{formatMegabytes(steamGame.recommendedMemoryMb)} RAM · {steamGame.recommendedCpuPercent} % CPU · {formatMegabytes(steamGame.recommendedDiskMb)} disque. Ce profil est un point de départ, pas une garantie de performances.</span></div><button type="button" className="secondary compact" onClick={() => applySteamRecommendation(steamGame)}>Appliquer</button></div>}
      {!selectedNode?.online && <div className="modpack-warning" role="alert">Choisissez un nœud en ligne avant de créer le serveur.</div>}
      <p className="hint">Les installations sont mises en file : une opération lourde par nœud pour limiter les pics de charge. Prévoyez de la mémoire libre pour Linux, Docker et Padock dans les limites du nœud.</p>
      <p className="hint">{busy ? 'Ajout dans la file d’opérations…' : platform === 'steamcmd' ? 'SteamCMD téléchargera et vérifiera les fichiers du serveur en arrière-plan. Le premier démarrage appliquera aussi les mises à jour disponibles.' : platform === 'sixm' || platform === 'fastermp' ? 'Suivez l’installation dans Opérations, puis démarrez le serveur depuis la console.' : software === 'CUSTOM' ? 'Le serveur est créé sans jar. Importez ensuite vos fichiers puis choisissez le jar dans le gestionnaire de fichiers.' : withModpack ? 'Le server pack sera installé en arrière-plan. Vous pourrez suivre sa progression dans Opérations.' : 'La création continuera en arrière-plan même si vous fermez la page.'}</p>
      <div className="modal-actions"><button type="button" className="secondary" onClick={onClose} disabled={busy}>Annuler</button><button className="primary" disabled={busy || gameUnavailable || !selectedNode?.online || selectedNode.maintenance || exceedsConfiguredCapacity || !allocationId || (platform === 'minecraft' && withModpack && !selected) || (platform === 'steamcmd' && !steamGame)}>{busy ? 'Préparation…' : platform === 'steamcmd' ? `Installer ${steamGame?.name ?? 'le jeu'}` : platform === 'fastermp' ? 'Créer le serveur FasterMP' : platform === 'sixm' ? 'Créer le serveur SixM' : withModpack ? 'Créer avec ce modpack' : 'Créer le serveur'}</button></div>
    </form>
  </div>;
}

function FastermpImports({ nodeId, onImported }: { nodeId: string; onImported: (server: Server) => void }) {
  type Candidate = Pick<Server, 'id' | 'name' | 'port' | 'memoryMb' | 'cpuPercent' | 'diskMb'>;
  const [items, setItems] = useState<Candidate[]>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const endpoint = `/api/nodes/${nodeId}/fastermp`;
  useEffect(() => {
    let active = true;
    void api<Candidate[]>(endpoint).then((list) => { if (active) setItems(list); })
      .catch((err) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [endpoint]);

  async function attach(item: Candidate) {
    if (pending) return;
    setPending(true);
    try { onImported(await api<Server>(endpoint + '/' + item.id, { method: 'POST' })); }
    catch (err) { setError((err as Error).message); setPending(false); }
  }
  return <>
    {error && <div className="alert" role="alert">{error}</div>}
    {!items && !error && <p className="hint">Recherche de serveurs existants…</p>}
    {items?.map((item) => <div key={item.id} className="resource-recommendation">
      <div><strong>{item.name} · UDP {item.port}</strong>
        <span>Instance existante · {formatMegabytes(item.memoryMb)} RAM · {item.cpuPercent} % CPU · {formatMegabytes(item.diskMb)} disque</span>
        <p>Rattacher à mon compte administrateur avec ses données et son port actuels, sans utiliser le formulaire de création.</p></div>
      <button type="button" className="primary" disabled={pending} onClick={() => void attach(item)}>Rattacher {item.name}</button>
    </div>)}
  </>;
}

function steamBaseAllocations(allocations: NetworkAllocation[], game: SteamGamePreset) {
  const offsets = [...new Set(game.ports.map((port) => port.allocationOffset))];
  return allocations.filter((candidate) => offsets.every((offset) => allocations.some((item) => item.ip === candidate.ip && item.port === candidate.port + offset)));
}

function formatDownloads(value: number) {
  return new Intl.NumberFormat('fr-FR', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

function formatMegabytes(value: number) {
  return value >= 1024 ? `${Math.round(value / 102.4) / 10} Go` : `${value} Mo`;
}

function allocationLabel(allocation: NetworkAllocation) {
  const address = allocation.alias || (allocation.ip === '0.0.0.0' ? 'Toutes les interfaces' : allocation.ip);
  return `${address}:${allocation.port}`;
}

function steamAllocationLabel(allocation: NetworkAllocation, game: SteamGamePreset) {
  const address = allocation.alias || (allocation.ip === '0.0.0.0' ? 'Toutes les interfaces' : allocation.ip);
  const maximumOffset = Math.max(...game.ports.map((port) => port.allocationOffset));
  return maximumOffset ? `${address}:${allocation.port}–${allocation.port + maximumOffset} · ${game.requiredAllocations} ports` : `${address}:${allocation.port} · TCP/UDP`;
}

function toSubdomain(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '');
}
