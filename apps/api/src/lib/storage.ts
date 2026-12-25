import { randomUUID } from "node:crypto";
import { supabaseForUser, STORAGE_BUCKET } from "./supabase";
import { LoggableError } from "./loggableError";

export class ObjectNotFoundError extends Error {
  constructor() {
    super("Object not found");
    this.name = "ObjectNotFoundError";
    Object.setPrototypeOf(this, ObjectNotFoundError.prototype);
  }
}

const OBJECT_PATH_PREFIX = "/objects/";

/** Converte il percorso pubblico dell'app ("/objects/<key>") nella chiave del bucket. */
export function objectPathToKey(objectPath: string): string {
  if (!objectPath.startsWith(OBJECT_PATH_PREFIX)) {
    throw new ObjectNotFoundError();
  }
  const key = objectPath.slice(OBJECT_PATH_PREFIX.length);
  if (!key || key.includes("..")) {
    throw new ObjectNotFoundError();
  }
  return key;
}

function sanitizeFileName(name: string): string {
  const base = name.split("/").pop() ?? "file";
  return base.replace(/[^\w.\-]+/g, "_").slice(0, 120) || "file";
}

/**
 * true se il file l'ha caricato questo utente: ogni caricamento sta nella
 * cartella di chi lo fa. Un percorso mandato dal browser si controlla sempre,
 * altrimenti si potrebbe consegnare (e farsi leggere) il file di un altro.
 */
export function isOwnUpload(authUserId: string, objectPath: string): boolean {
  const prefix = `${OBJECT_PATH_PREFIX}uploads/${authUserId}/`;
  return objectPath.startsWith(prefix) && /^[0-9a-f-]{36}\/[\w.\-]{1,120}$/.test(objectPath.slice(prefix.length));
}

/**
 * Genera un URL firmato per l'upload diretto dal browser al bucket Supabase.
 * L'operazione avviene per conto dell'utente autenticato (policy RLS).
 */
export async function createUploadUrl(
  accessToken: string,
  authUserId: string,
  fileName: string,
): Promise<{ uploadURL: string; objectPath: string }> {
  const key = `uploads/${authUserId}/${randomUUID()}/${sanitizeFileName(fileName)}`;
  const supabase = supabaseForUser(accessToken);

  const { data, error } = await supabase.storage.from(STORAGE_BUCKET).createSignedUploadUrl(key);
  if (error || !data) {
    throw new LoggableError("Impossibile creare l'URL di upload", { cause: error ?? undefined });
  }

  return { uploadURL: data.signedUrl, objectPath: `${OBJECT_PATH_PREFIX}${key}` };
}

/**
 * Scarica un oggetto dal bucket per conto dell'utente autenticato. Chi puo'
 * leggere cosa lo decide la policy del bucket (packages/db/src/setup.ts):
 * chi ha caricato il file e i docenti della sua classe.
 */
export async function downloadObject(accessToken: string, objectPath: string): Promise<Buffer> {
  const key = objectPathToKey(objectPath);
  const supabase = supabaseForUser(accessToken);

  const { data, error } = await supabase.storage.from(STORAGE_BUCKET).download(key);
  if (error || !data) {
    throw new ObjectNotFoundError();
  }
  return Buffer.from(await data.arrayBuffer());
}

/**
 * Cancella dei file dal bucket per conto dell'utente. Passano solo quelli gia'
 * in lista in file_deletions (vedi lib/erasure.ts).
 */
export async function removeObjects(accessToken: string, keys: string[]): Promise<void> {
  const bucket = supabaseForUser(accessToken).storage.from(STORAGE_BUCKET);
  for (let i = 0; i < keys.length; i += 100) {
    const { error } = await bucket.remove(keys.slice(i, i + 100));
    if (error) throw new LoggableError("Cancellazione dei file non riuscita", { cause: error });
  }
}
