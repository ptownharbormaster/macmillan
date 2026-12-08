/**
 * Storage backends for the MacMillan Pier telemetry relay.
 * Zero external dependencies — uses Web-Standard APIs and dynamic Node.js 22
 * built-in imports only when JsonFileRelayStore methods are invoked so this
 * module can also be bundled safely into Cloudflare Workers.
 */

export class MemoryRelayStore {
  /**
   * @param {{ assets?: Record<string, unknown>, updatedAt?: number | null } | null} [initialState]
   */
  constructor(initialState = null) {
    this._state = initialState ? structuredClone(initialState) : null;
  }

  get state() {
    return this._state ? structuredClone(this._state) : { assets: {}, updatedAt: null };
  }

  async load() {
    return this._state ? structuredClone(this._state) : null;
  }

  async save(data) {
    this._state = data ? structuredClone(data) : null;
  }
}

export class JsonFileRelayStore {
  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    if (!filePath || typeof filePath !== "string") {
      throw new TypeError("JsonFileRelayStore requires a non-empty filePath");
    }
    this.filePath = filePath;
    this._writeQueue = Promise.resolve();
  }

  async load() {
    const { readFile } = await import("node:fs/promises");
    try {
      const raw = await readFile(this.filePath, "utf8");
      if (!raw.trim()) return null;
      return JSON.parse(raw);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        return null;
      }
      throw err;
    }
  }

  async save(data) {
    const snapshot = structuredClone(data);
    const run = this._writeQueue.then(() => this._writeAtomic(snapshot));
    this._writeQueue = run.catch(() => {});
    return run;
  }

  async _writeAtomic(data) {
    const { mkdir, writeFile, rename, unlink } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    const payload = JSON.stringify(data, null, 2);
    try {
      await writeFile(tmpPath, payload, "utf8");
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
}

export class CloudflareKvRelayStore {
  /**
   * @param {{ get: (key: string, type?: string) => Promise<any>, put: (key: string, value: string) => Promise<void> } | null | undefined} kvNamespace
   * @param {string} [key]
   */
  constructor(kvNamespace, key = "pier_infra_state_v1") {
    this.kv = kvNamespace;
    this.key = key;
  }

  async load() {
    if (!this.kv) return null;
    const data = await this.kv.get(this.key, "json");
    return data ?? null;
  }

  async save(data) {
    if (!this.kv) return;
    await this.kv.put(this.key, JSON.stringify(data));
  }
}
