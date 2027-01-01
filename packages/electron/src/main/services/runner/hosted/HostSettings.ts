/**
 * Keeps what a runner's host knows of the user's settings the same as they are here. It
 * compares them with what the host confirmed on this connection and sends the parts that
 * differ, so whoever changes a setting only has to say that something changed.
 */
import type { HostMethods } from '@nimbalyst/runner/protocol';

export type HostConfiguration = HostMethods['configure']['params'];

export class HostSettings {
  /** By project path, and '' for what is the same for all projects. Holds tokens: never written down. */
  private readonly confirmed = new Map<string, string>();
  private sending: Promise<unknown> = Promise.resolve();

  constructor(private readonly send: (changes: HostConfiguration) => Promise<unknown>) {}

  /** A new connection: another computer may have changed them. */
  reset(): void {
    this.confirmed.clear();
  }

  /** Resolves when the host has them. One after the other, so an older state never replaces a newer one. */
  bring(read: () => Promise<HostConfiguration>): Promise<void> {
    const work = this.sending.then(async () => {
      const { config, projects = [] } = await read();
      const now = new Map(projects.map((project) => [project.projectPath, JSON.stringify(project)]));
      if (config) now.set('', JSON.stringify(config));
      for (const [key, json] of now) if (this.confirmed.get(key) === json) now.delete(key);
      if (now.size === 0) return;
      await this.send({ ...(now.has('') ? { config } : {}), projects: projects.filter(({ projectPath }) => now.has(projectPath)) });
      for (const [key, json] of now) this.confirmed.set(key, json);
    });
    this.sending = work.catch(() => {});
    return work;
  }
}
