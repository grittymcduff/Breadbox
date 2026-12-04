// Talks to the Porchlight server and keeps one circle's decrypted data in sync.
import { encryptJSON, decryptJSON, makeInvite, openInvite, inviteLink, newCircleKey } from './vault.js';

export class ApiError extends Error { constructor(status, msg, body) { super(msg); this.status = status; this.body = body; } }

export function createApi({ base = '', fetchFn = globalThis.fetch.bind(globalThis), headers = {} } = {}) {
  async function call(method, path, data) {
    const res = await fetchFn(base + '/api' + path, {
      method, credentials: 'include',
      headers: { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, out.error || res.statusText, out);
    return { out, res };
  }
  const api = {
    raw: call,
    me: async () => (await call('GET', '/me')).out,

    // Creates a circle for a new person cared for. Returns its id and key;
    // the caller keeps the key (keyStore.put) and shows the recovery code.
    async createCircle(initialData) {
      const key = await newCircleKey();
      const { out } = await call('POST', '/circles', {});
      const c = new Circle(api, out.id, key);
      c.role = 'owner'; c.version = out.version; c.data = {};
      await c.save(() => initialData);
      return c;
    },

    async invite(circle, role, origin, ttlDays = 7) {
      const inv = await makeInvite(circle.key);
      const { out } = await call('POST', `/circles/${circle.id}/invites`, { role, ttlDays, wrappedKey: inv.wrappedKey, wrapIv: inv.wrapIv });
      return { link: inviteLink(origin, out.id, inv.secret), expiresAt: out.expiresAt };
    },

    async acceptInvite(inviteId, secret, displayName) {
      const { out } = await call('POST', `/invites/${inviteId}/accept`, { displayName });
      const key = await openInvite(secret, out.wrappedKey, out.wrapIv);
      const c = new Circle(api, out.circleId, key);
      await c.load();
      return c;
    },
  };
  return api;
}

export class Circle {
  constructor(api, id, key) { Object.assign(this, { api, id, key, version: 0, data: null, role: null, members: [] }); }

  async load() {
    const { out } = await this.api.raw('GET', `/circles/${this.id}`);
    this.role = out.role; this.members = out.members;
    this.data = out.data.version ? await decryptJSON(this.key, out.data, this.id) : {};
    this.version = out.data.version;
    return this;
  }

  // Cheap check for changes other people made. Returns true if data changed.
  async refresh() {
    const { out } = await this.api.raw('GET', `/circles/${this.id}?since=${this.version}`);
    this.role = out.role; this.members = out.members;
    if (!out.changed) return false;
    this.data = out.data.version ? await decryptJSON(this.key, out.data, this.id) : {};
    this.version = out.data.version;
    return true;
  }

  // Saves a change. The change is a function applied to the data, so if
  // someone else saved first it is simply applied again to their version.
  async save(change, tries = 4) {
    for (let i = 0; i < tries; i++) {
      const draft = structuredClone(this.data);
      const next = change(draft) ?? draft; // a change may edit the draft in place or return new data
      const blob = await encryptJSON(this.key, next, this.id);
      try {
        const { out } = await this.api.raw('PUT', `/circles/${this.id}/data`, { baseVersion: this.version, ...blob });
        this.data = next; this.version = out.version;
        return this;
      } catch (e) {
        if (e.status !== 409) throw e;
        const cur = e.body.current;
        this.data = cur.version ? await decryptJSON(this.key, cur, this.id) : {};
        this.version = cur.version;
      }
    }
    throw new Error('Could not save: too many people editing at once. Try again.');
  }
}
