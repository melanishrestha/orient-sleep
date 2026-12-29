/**
 * Session storage that never throws. When the browser blocks or fills storage,
 * values live in memory until the page is reloaded, so the quiz still works.
 */
const memory = new Map<string, string>();

export const session = {
  getItem(key: string): string | null {
    const held = memory.get(key);
    if (held !== undefined) return held;
    try {
      return window.sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      window.sessionStorage.setItem(key, value);
      memory.delete(key);
    } catch {
      memory.set(key, value);
    }
  },
  removeItem(key: string): void {
    memory.delete(key);
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Blocked storage holds nothing to remove
    }
  },
};
