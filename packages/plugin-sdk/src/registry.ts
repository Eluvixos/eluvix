/**
 * Declarative Plugin Registry honoring per-tenant `assignedConnectors`.
 */
import type { EluvixCapabilityPlugin } from './types.js';

export class PluginRegistry {
  private readonly plugins = new Map<string, EluvixCapabilityPlugin>();

  register(plugin: EluvixCapabilityPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  get(id: string): EluvixCapabilityPlugin | undefined {
    return this.plugins.get(id);
  }

  listAll(): EluvixCapabilityPlugin[] {
    return [...this.plugins.values()];
  }

  listForTenant(assignedConnectors: string[]): EluvixCapabilityPlugin[] {
    const allowed = new Set(assignedConnectors.map((c) => c.trim().toLowerCase()));
    return [...this.plugins.values()].filter((p) => allowed.has(p.id.toLowerCase()));
  }
}
