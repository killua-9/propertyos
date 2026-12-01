import "server-only";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Local file storage for documents: ./uploads/<orgId>/<uuid>-<safe name>.
 * Swap this module for S3 / object storage in production; the storageKey is the relative path.
 */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export const ALLOWED_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  txt: "text/plain",
};

const ROOT = path.resolve(process.cwd(), "uploads");

/** File-system safe version of a user-supplied file name. */
export function safeFileName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 120);
  return cleaned || "file";
}

export function extensionOf(name: string) {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : "";
}

/** Validate size and type. Returns the mime type to store, or throws a friendly error. */
export function checkUpload(name: string, size: number) {
  if (size <= 0) throw new Error("The file is empty.");
  if (size > MAX_UPLOAD_BYTES) throw new Error("Files must be 20 MB or smaller.");
  const mime = ALLOWED_TYPES[extensionOf(name)];
  if (!mime) throw new Error("Only PDF, image, Office (Word, Excel, PowerPoint), CSV and text files are allowed.");
  return mime;
}

function resolveKey(storageKey: string) {
  const full = path.resolve(ROOT, storageKey);
  if (!full.startsWith(ROOT + path.sep)) throw new Error("Invalid storage key");
  return full;
}

export async function saveFile(orgId: string, file: File) {
  const mimeType = checkUpload(file.name, file.size);
  const safeOrg = orgId.replace(/[^A-Za-z0-9_-]/g, "");
  const storageKey = `${safeOrg}/${randomUUID()}-${safeFileName(file.name)}`;
  const full = resolveKey(storageKey);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, Buffer.from(await file.arrayBuffer()));
  return { storageKey, mimeType, sizeBytes: file.size };
}

/** Read a stored file, or null when missing (e.g. seeded "demo/..." keys with no file). */
export async function readStoredFile(storageKey: string): Promise<Buffer | null> {
  if (storageKey.startsWith("demo/")) return null;
  try {
    const full = resolveKey(storageKey);
    await stat(full);
    return await readFile(full);
  } catch {
    return null;
  }
}

/** Store generated content (e.g. approved minutes) as a file. */
export async function saveBuffer(orgId: string, name: string, data: Buffer | string) {
  const safeOrg = orgId.replace(/[^A-Za-z0-9_-]/g, "");
  const storageKey = `${safeOrg}/${randomUUID()}-${safeFileName(name)}`;
  const full = resolveKey(storageKey);
  await mkdir(path.dirname(full), { recursive: true });
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  await writeFile(full, buf);
  return { storageKey, sizeBytes: buf.length };
}
