// Reserve synchronously before the first await so concurrent HTTP requests
// cannot start unlimited installers on the same node.
export class WorkloadGate {
  private readonly active = new Map<string, Set<string>>();

  constructor(private readonly limit = 4) {}

  acquire(id: string, nodes: string[]) {
    if (this.active.has(id) || this.active.size >= this.limit) return false;
    const resources = new Set(nodes);
    for (const occupied of this.active.values()) {
      if ([...resources].some((node) => occupied.has(node))) return false;
    }
    this.active.set(id, resources);
    return true;
  }

  release(id: string) { this.active.delete(id); }
}
