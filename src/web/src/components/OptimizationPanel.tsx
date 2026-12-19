import { useEffect, useState } from 'react';
import { api, type Server } from '../api';

type Profile = 'manual' | 'balanced' | 'low-load';
interface Settings { profile: Profile; viewDistance?: number; simulationDistance?: number }
interface Preview { current: { profile: string; viewDistance?: string; simulationDistance?: string }; balanced: Settings; lowLoad: Settings }

export function OptimizationPanel({ server, onApplied }: { server: Server; onApplied: () => void }) {
  const [data, setData] = useState<Preview>();
  const [profile, setProfile] = useState<Profile>('manual');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true; setData(undefined); setError(''); setMessage('');
    void api<Preview>(`/api/servers/${server.id}/optimization`).then((result) => {
      if (!active) return;
      setData(result); setProfile(result.current.profile === 'balanced' || result.current.profile === 'low-load' ? result.current.profile : 'manual');
    }).catch((err) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [server.id, server.memoryMb, server.cpuPercent, server.software, server.version]);

  const preview = profile === 'balanced' ? data?.balanced : profile === 'low-load' ? data?.lowLoad : undefined;
  async function apply() {
    setBusy(true); setError(''); setMessage('');
    try {
      await api(`/api/servers/${server.id}/optimization`, { method: 'PUT', body: JSON.stringify({ profile }) });
      setData(await api<Preview>(`/api/servers/${server.id}/optimization`));
      onApplied();
      setMessage(profile === 'manual' ? 'Mode manuel activé. Les valeurs déjà écrites dans server.properties sont conservées et peuvent être modifiées.' : 'Profil enregistré. Il sera appliqué au prochain démarrage.');
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return <section className="content-panel optimization-panel"><div className="content-toolbar"><div><h2>Optimisation Minecraft</h2><small>Profils de départ pour Paper, Vanilla, Fabric, Forge et NeoForge</small></div></div>
    {error && <div className="alert" role="alert">{error}</div>}{message && <div className="success-banner">{message}</div>}
    {data && <>
      <p>Distances pilotées au démarrage : affichage {data.current.viewDistance ?? 'manuel'} · simulation {data.current.simulationDistance ?? 'manuelle'}.</p>
      <label>Profil<select value={profile} onChange={(event) => setProfile(event.target.value as Profile)} disabled={busy}><option value="manual">Manuel — ne plus imposer les distances</option><option value="balanced" disabled={server.software === 'CUSTOM'}>Équilibré</option><option value="low-load" disabled={server.software === 'CUSTOM'}>Charge réduite</option></select></label>
      {preview && <p>Réglages proposés avec les ressources actuelles : affichage <strong>{preview.viewDistance} chunks</strong> · simulation <strong>{preview.simulationDistance ? `${preview.simulationDistance} chunks` : 'non modifiée sur cette version'}</strong>.</p>}
      <p>Réduire la simulation limite les chunks actifs autour des joueurs : certaines fermes éloignées peuvent s’arrêter. Les chunks forcés par les mods ne sont pas nécessairement concernés. Aucun changement du tick rate, des recettes, de la redstone ou des machines.</p>
      <div className="properties-actions"><span>{server.status === 'stopped' ? 'Application au prochain démarrage. Après un changement de ressources, réappliquez le profil pour recalculer les distances.' : 'Arrêtez le serveur pour appliquer un profil.'}</span><button type="button" className="primary" disabled={busy || server.status !== 'stopped' || Boolean(server.activeJob)} onClick={() => void apply()}>{busy ? 'Application…' : 'Appliquer le profil'}</button></div>
    </>}
    <details><summary>Un mod ou une machine fait toujours chuter les TPS ?</summary><p>Le panel ne peut pas rendre le code d’un mod multithreadé. Un tick dépassant 50 ms empêche de tenir 20 TPS, même si d’autres cœurs restent libres. Plus de RAM ne corrige pas systématiquement cette situation.</p><p>Utilisez une version de Spark compatible avec votre loader pour mesurer les ticks lents et identifier les fonctions coûteuses. Les commandes et l’installation dépendent de votre version. Padock n’installe aucun mod ni ne publie de rapport automatiquement.</p><a href="https://spark.lucko.me/docs/guides/Finding-lag-spikes" target="_blank" rel="noreferrer">Guide Spark : rechercher les pics de lag</a></details>
  </section>;
}
