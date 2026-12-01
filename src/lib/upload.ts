import { toast } from "sonner";
import { api } from "./api";
import { decodeText, isPdf } from "./file-type";

/** A file waiting to be uploaded and the folders (relative to the drop target) it belongs in. */
export type Pending = { file: File; dirs: string[] };

function readAll(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    // readEntries hands out the directory in batches and signals the end with an empty one.
    const next = () => reader.readEntries((batch) => (batch.length ? (all.push(...batch), next()) : resolve(all)), reject);
    next();
  });
}

async function walk(entry: FileSystemEntry, dirs: string[], out: Pending[]) {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ file, dirs });
  } else if (entry.isDirectory) {
    const children = await readAll((entry as FileSystemDirectoryEntry).createReader());
    for (const child of children) await walk(child, [...dirs, entry.name], out);
  }
}

/** Files of a drop, including everything inside dropped folders. Must be called inside the drop handler. */
export async function collectDropped(data: DataTransfer): Promise<Pending[]> {
  // The entries are only readable while the drop event is being handled, so grab them before awaiting.
  const entries = [...data.items].map((item) => item.webkitGetAsEntry?.()).filter((entry): entry is FileSystemEntry => !!entry);
  if (!entries.length) return [...data.files].map((file) => ({ file, dirs: [] }));
  const out: Pending[] = [];
  for (const entry of entries) await walk(entry, [], out);
  return out;
}

const PARALLEL = 3;

/** PDFs and anything that reads as text. The server decides again, this only spares the upload. */
async function showable(file: File) {
  const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
  return isPdf(head) || decodeText(head) !== null;
}

/** What to do with files whose name the target folder already has. */
export type DuplicateChoice = "skip" | "replace" | "keep";
/** Asks the user about the given names; null cancels the whole upload. */
export type AskDuplicates = (names: string[]) => Promise<DuplicateChoice | null>;

/** Asks one question at a time, so two uploads started at once never share one dialog. */
export function oneAtATime(ask: AskDuplicates): AskDuplicates {
  let last: Promise<unknown> = Promise.resolve();
  return (names) => {
    const asked = last.then(() => ask(names));
    last = asked;
    return asked;
  };
}

/**
 * Where uploads go. Without createFolder (public links), files from dropped folders land in parentId itself.
 * Without duplicates (public links), a file whose name is taken always becomes "name (2).ext".
 */
export type UploadTarget = {
  upload: (parentId: string | null, file: File, duplicate?: "keep" | "replace") => Promise<unknown>;
  createFolder?: (parentId: string | null, name: string) => Promise<{ id: string }>;
  duplicates?: { find: (parentId: string | null, names: string[]) => Promise<string[]>; ask: AskDuplicates };
};

/** The signed-in API. With ask, files whose name the target folder has already go through it first. */
export function signedIn(ask?: AskDuplicates): UploadTarget {
  return {
    upload: api.upload,
    createFolder: api.createFolder,
    duplicates: ask && { find: async (parentId, names) => (await api.duplicates(parentId, names)).names, ask },
  };
}

/**
 * Recreates the dropped folder structure below parentId, uploads the files and reports progress as a toast.
 * Only files that land in parentId itself are checked for duplicates: dropped folders are created
 * new (an existing name gets " (2)"), so nothing inside them can clash.
 */
export async function uploadAll(parentId: string | null, pending: Pending[], to: UploadTarget = signedIn()) {
  const checked = await Promise.all(pending.map(({ file }) => showable(file).catch(() => false)));
  let accepted = pending.filter((_, index) => checked[index]);
  const skipped = pending.length - accepted.length;
  if (skipped) toast.warning(skipped === 1 ? "1 Datei übersprungen, sie ist weder PDF noch Text" : `${skipped} Dateien übersprungen, sie sind weder PDF noch Text`);
  if (!accepted.length) return;

  // Names to replace. Only the files the user was asked about, never the rest of the batch.
  let replace = new Set<string>();
  const direct = accepted.filter(({ dirs }) => !dirs.length).map(({ file }) => file.name);
  if (to.duplicates && direct.length) {
    const found: string[] = [];
    try {
      // The server takes at most 1000 names per request.
      for (let i = 0; i < direct.length; i += 1000) found.push(...(await to.duplicates.find(parentId, direct.slice(i, i + 1000))));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Hochladen fehlgeschlagen");
      return;
    }
    if (found.length) {
      const choice = await to.duplicates.ask(found);
      if (!choice) return;
      if (choice === "skip") {
        const existing = new Set(found);
        accepted = accepted.filter(({ file, dirs }) => dirs.length || !existing.has(file.name));
        toast.info(found.length === 1 ? "1 Duplikat übersprungen" : `${found.length} Duplikate übersprungen`);
        if (!accepted.length) return;
      } else if (choice === "replace") replace = new Set(found);
    }
  }

  const id = toast.loading(`0 von ${accepted.length} hochgeladen`);
  const failures: string[] = [];
  let done = 0;

  try {
    // Folders first and one at a time, so two files of the same folder don't both create it.
    const folderIds = new Map<string, string | null>([["", parentId]]);
    const targets: (string | null)[] = [];
    const createFolder = to.createFolder;
    for (const { dirs } of accepted) {
      let key = "";
      let current = parentId;
      if (createFolder) {
        for (const dir of dirs) {
          key += `/${dir}`;
          if (!folderIds.has(key)) folderIds.set(key, (await createFolder(current, dir)).id);
          current = folderIds.get(key)!;
        }
      }
      targets.push(current);
    }

    let next = 0;
    const worker = async () => {
      while (next < accepted.length) {
        const index = next++;
        const { file, dirs } = accepted[index];
        try {
          await to.upload(targets[index], file, !dirs.length && replace.has(file.name) ? "replace" : "keep");
        } catch (error) {
          failures.push(`${file.name}: ${error instanceof Error ? error.message : "fehlgeschlagen"}`);
        }
        toast.loading(`${++done} von ${accepted.length} hochgeladen`, { id });
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  } catch (error) {
    failures.push(error instanceof Error ? error.message : "Hochladen fehlgeschlagen");
  }

  const uploaded = accepted.length - failures.length;
  if (failures.length) toast.error(`${failures.length} nicht hochgeladen`, { id, description: failures.slice(0, 5).join("\n") });
  else toast.success(uploaded === 1 ? "1 Datei hochgeladen" : `${uploaded} Dateien hochgeladen`, { id });
}
