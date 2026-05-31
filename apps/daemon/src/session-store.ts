export type SessionStore = {
  touch(id: string, now?: number): void;
  has(id: string, now?: number): boolean;
  delete(id: string): void;
  clear(): void;
  sweep(now?: number): void;
  size(): number;
};

export function createSessionStore(timeoutMs: number, clock: () => number = Date.now): SessionStore {
  const sessions = new Map<string, number>();

  function expiresAt(now = clock()): number {
    return now + timeoutMs;
  }

  return {
    touch(id, now = clock()) {
      sessions.set(id, expiresAt(now));
    },
    has(id, now = clock()) {
      const expiry = sessions.get(id);
      if (!expiry || expiry <= now) {
        sessions.delete(id);
        return false;
      }
      return true;
    },
    delete(id) {
      sessions.delete(id);
    },
    clear() {
      sessions.clear();
    },
    sweep(now = clock()) {
      for (const [id, expiry] of sessions) {
        if (expiry <= now) {
          sessions.delete(id);
        }
      }
    },
    size() {
      return sessions.size;
    },
  };
}
