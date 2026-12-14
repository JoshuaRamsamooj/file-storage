/**
 * Remembers server-side upload sessions across page reloads so that
 * re-selecting the same file resumes instead of restarting.
 */
export interface ResumeRecord {
  uploadId: string;
  fileName: string;
  size: number;
  /** Missing on records saved before spaces existed. */
  spaceId?: string;
  parentId: string | null;
  relativeDir: string[];
  savedAt: number;
}

export interface ResumeStore {
  get(fingerprint: string): ResumeRecord | undefined;
  set(fingerprint: string, record: ResumeRecord): void;
  delete(fingerprint: string): void;
  entries(): [string, ResumeRecord][];
}

export class MemoryResumeStore implements ResumeStore {
  private readonly map = new Map<string, ResumeRecord>();
  get(k: string) {
    return this.map.get(k);
  }
  set(k: string, r: ResumeRecord) {
    this.map.set(k, r);
  }
  delete(k: string) {
    this.map.delete(k);
  }
  entries() {
    return [...this.map.entries()];
  }
}

/** Records are namespaced per user so people sharing a browser never see each other's uploads. */
export class LocalStorageResumeStore implements ResumeStore {
  private readonly prefix: string;

  constructor(
    userId: string,
    private readonly maxAgeMs = 24 * 60 * 60 * 1000,
  ) {
    this.prefix = `fss.upload:${userId}:`;
  }

  get(k: string): ResumeRecord | undefined {
    try {
      const raw = localStorage.getItem(this.prefix + k);
      if (!raw) return undefined;
      const rec = JSON.parse(raw) as ResumeRecord;
      if (Date.now() - rec.savedAt > this.maxAgeMs) {
        localStorage.removeItem(this.prefix + k);
        return undefined;
      }
      return rec;
    } catch {
      return undefined;
    }
  }
  set(k: string, r: ResumeRecord) {
    try {
      localStorage.setItem(this.prefix + k, JSON.stringify(r));
    } catch {
      /* storage full or disabled: resume-after-reload is best effort */
    }
  }
  delete(k: string) {
    try {
      localStorage.removeItem(this.prefix + k);
    } catch {
      /* ignore */
    }
  }
  entries(): [string, ResumeRecord][] {
    const out: [string, ResumeRecord][] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(this.prefix)) continue;
        const fp = key.slice(this.prefix.length);
        const rec = this.get(fp);
        if (rec) out.push([fp, rec]);
      }
    } catch {
      /* ignore */
    }
    return out;
  }
}
