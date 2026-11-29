import path from 'node:path';

export interface RepositoryConfig {
  id: string; provider: 'github'; owner: string; name: string; fullName: string;
  localPath: string; defaultBranch: string; enabled: boolean; source: 'config';
}

/** Explicit allowlist. Repositories must be registered before an event can access them. */
export class RepositoryRegistry {
  private readonly repositories = new Map<string, RepositoryConfig>();
  list(): RepositoryConfig[] {
    return [...new Set(this.repositories.values())];
  }
  register(repository: RepositoryConfig): void {
    const normalized = { ...repository, localPath: path.resolve(repository.localPath) };
    this.repositories.set(repository.fullName.toLowerCase(), normalized);
    this.repositories.set(normalized.localPath, normalized);
  }
  registerLocal(fullName: string, localPath: string, defaultBranch = 'main'): void {
    const [owner, name, extra] = fullName.split('/');
    if (!owner || !name || extra || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new Error(`Invalid GitHub repository name in MARK_REPOSITORIES: ${fullName}`);
    }
    if (!path.isAbsolute(localPath)) throw new Error(`Repository path must be absolute: ${localPath}`);
    this.register({ id: fullName, provider: 'github', owner, name, fullName, localPath, defaultBranch, enabled: true, source: 'config' });
  }
  resolve(nameOrPath: string): RepositoryConfig | undefined {
    const byName = this.repositories.get(nameOrPath.toLowerCase());
    const byPath = this.repositories.get(path.resolve(nameOrPath));
    const found = byName ?? byPath;
    return found?.enabled ? found : undefined;
  }
}

export const repositoryRegistry = new RepositoryRegistry();
