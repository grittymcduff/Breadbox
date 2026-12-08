// Document vault: each file is encrypted on this device with its own key before upload.
// Part of the signed-in app: ../live.js passes in what it shares.
import { decryptBytes, importKey, newFileKey, encryptFile, decryptFile } from '../vault.js';

export function createDocs(ctx) {
  const { api, entries } = ctx;
  return {
    // Each file gets its own key, kept inside the (encrypted) Documents section.
    async put(C, id, bytes) {
      const fk = await newFileKey();
      await api.raw('PUT', `/circles/${C.id}/docs/${id}`, await encryptFile(fk, bytes, C.id, id));
      return fk;
    },
    async get(C, d) {
      const out = (await api.raw('GET', `/circles/${C.id}/docs/${d.id}`)).out;
      if (d.fk) return decryptFile(d.fk, out, C.id, d.id);
      return decryptBytes(await importKey(d.lk), out, C.id, d.id); // uploaded before version 2
    },
    async del(C, id) {
      await api.raw('DELETE', `/circles/${C.id}/docs/${id}`);
    },
    canWrite: C => entries.get(C.id)?.circle.role !== 'viewer',
  };
}
