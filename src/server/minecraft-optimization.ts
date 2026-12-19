export type OptimizationProfile = 'manual' | 'balanced' | 'low-load';
export interface OptimizationSettings {
  profile: OptimizationProfile;
  viewDistance?: number;
  simulationDistance?: number;
}

export function minecraftOptimization(server: { software: string; version: string; memoryMb: number; cpuPercent: number }, profile: OptimizationProfile): OptimizationSettings {
  if (profile === 'manual' || server.software === 'CUSTOM' || server.software === 'STEAMCMD' || server.software === 'SIXM' || server.software === 'FASTERMP') return { profile: 'manual' };
  const modded = ['FABRIC', 'FORGE', 'NEOFORGE'].includes(server.software);
  const constrained = server.memoryMb < (modded ? 6144 : 4096) || server.cpuPercent < 200;
  const viewDistance = profile === 'low-load' ? 5 : constrained || modded ? 6 : 8;
  const simulationDistance = profile === 'low-load' || constrained || modded ? 4 : 6;
  // Simulation distance was introduced in 1.18. Unknown/custom version strings
  // are not assumed to support it; yearly versions (26.x+) do.
  const version = server.version.toUpperCase();
  const match = /^(\d+)\.(\d+)(?:\.|$)/.exec(version);
  const simulationSupported = version === 'LATEST' || Boolean(match && (Number(match[1]) >= 26 || Number(match[1]) === 1 && Number(match[2]) >= 18));
  return { profile, viewDistance, ...(simulationSupported ? { simulationDistance } : {}) };
}
