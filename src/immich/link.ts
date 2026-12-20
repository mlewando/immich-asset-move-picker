// Hard link: after a move, each original's file name points to the family copy's file, so the
// photo is stored once. The family copy is the family asset with the original's bytes
// (checksum). Live photos: the still and its video are both linked.
//
// Per pair, before linking: both files exist and are regular files (lstat: never a symlink),
// same size, and the family file's sha1 equals the original's checksum. Already the same inode
// → nothing to do (resume). Then link(family, <original dir>/.picker-<uuid>.tmp) and rename it
// over the original's name: atomic, the original name never disappears. Both names must be on
// the same filesystem, so the library share is 1 mount (else link fails with EXDEV).
//
// upload/ on its own mount (a local disk, see onShare): a new file sits there until Immich's
// Storage Template Migration moves it to library/ on the share. A pair split across the 2 is
// 'pending', not a failure. A pair both in upload/ is linked anyway, but Immich moves each name
// on its own (copy + unlink), so it may end as 2 copies again: the move is not done until both
// are on the share, and linking them again there joins them back (see offShare).
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Db } from './db.ts';
import { UPLOAD_PREFIX } from './paths.ts';

export type LinkPair = {
  originalId: string;
  originalPath: string; // Immich path
  checksum: Buffer; // sha1 of the original's bytes
  familyPath: string | null; // Immich path of the family asset with these bytes, if any
};

export type LinkResult = { id: string; path: string } & (
  | { result: 'linked' | 'already' }
  // pending: on 2 filesystems because Immich hasn't moved a file to the share yet.
  // transient: a later try may succeed (see isTransient).
  | { result: 'pending' | 'mismatch' | 'failed'; reason: string; transient?: boolean }
);

export type LinkDeps = {
  pairs(originalIds: string[]): Promise<LinkPair[]>;
  // Immich path → local path, or null when outside the mapped library.
  localPath(immichPath: string): string | null;
  // Whether a file is on the library share (see onShare in paths.ts).
  onShare(immichPath: string): boolean;
};

export async function linkToFamily(deps: LinkDeps, originalIds: string[]): Promise<LinkResult[]> {
  const out: LinkResult[] = [];
  for (const p of await deps.pairs(originalIds)) {
    const r = { id: p.originalId, path: p.originalPath };
    try {
      out.push({ ...r, ...(await linkPair(deps, p)) });
    } catch (err) {
      // A file moved meanwhile (Storage Template Migration): the next try reads the new paths.
      const moved = (err as NodeJS.ErrnoException).code === 'ENOENT';
      out.push({ ...r, result: 'failed', reason: describe(err, p), ...(moved && { transient: true }) });
    }
  }
  return out;
}

type Outcome = { result: 'linked' | 'already' } | { result: 'pending' | 'mismatch' | 'failed'; reason: string };

async function linkPair(deps: LinkDeps, p: LinkPair): Promise<Outcome> {
  if (!p.familyPath) return { result: 'failed', reason: 'no family copy with the same bytes' };
  const original = deps.localPath(p.originalPath);
  const family = deps.localPath(p.familyPath);
  if (!original || !family) return { result: 'failed', reason: 'file outside the mapped library' };

  const [o, f] = await Promise.all([lstat(original), lstat(family)]);
  if (!o.isFile() || !f.isFile()) return { result: 'mismatch', reason: 'not a regular file' };
  if (o.dev === f.dev && o.ino === f.ino) return { result: 'already' };
  const pending = { result: 'pending', reason: 'not on the library share yet' } as const;
  const offShare = !deps.onShare(p.originalPath) || !deps.onShare(p.familyPath);
  if (offShare && o.dev !== f.dev) return pending;
  if (o.size !== f.size) return { result: 'mismatch', reason: `size differs (original ${o.size}, family ${f.size} bytes)` };
  const sha1 = await sha1Of(family);
  if (!sha1.equals(p.checksum)) {
    return { result: 'mismatch', reason: `family file's sha1 ${sha1.toString('hex')} ≠ original's ${p.checksum.toString('hex')}` };
  }

  const tmp = join(dirname(original), `.picker-${randomUUID()}.tmp`);
  try {
    await link(family, tmp);
  } catch (err) {
    // Off the share, linking early is only a bonus: upload/ may be mounted read-only, or as a
    // 2nd mount of the same filesystem (same dev, still EXDEV). Linked once on the share.
    const code = (err as NodeJS.ErrnoException).code;
    if (offShare && (code === 'EXDEV' || code === 'EROFS')) return pending;
    throw err;
  }
  try {
    await rename(tmp, original);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return { result: 'linked' };
}

function sha1Of(path: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1');
    createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest()));
  });
}

function describe(err: unknown, p: LinkPair): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') {
    // E.g. Storage Template Migration moved it meanwhile: a retry re-reads the paths.
    return 'file not found (moved by Storage Template Migration? a retry re-reads the paths)';
  }
  if (code === 'EXDEV') return 'original and family file are on different filesystems (mount the whole library share once)';
  return `${code ?? (err as Error).message} (${p.originalPath})`;
}

export function sqlLinkPairs(db: Db, familyId: () => Promise<string>): LinkDeps['pairs'] {
  return async (originalIds) => {
    if (!originalIds.length) return [];
    // The originals plus their live-photo videos; each with the family asset holding its bytes.
    return db.query<LinkPair>(
      `SELECT o.id AS "originalId", o."originalPath", o.checksum, f."originalPath" AS "familyPath"
         FROM public.asset o
         LEFT JOIN LATERAL (
           SELECT "originalPath" FROM public.asset f
            WHERE f.checksum = o.checksum AND f."ownerId" = $2 AND f."libraryId" IS NULL
              AND f."deletedAt" IS NULL AND f.status = 'active'
            LIMIT 1) f ON true
        WHERE o.id = ANY($1::uuid[])
           OR o.id IN (SELECT "livePhotoVideoId" FROM public.asset WHERE id = ANY($1::uuid[]))
        ORDER BY o."originalPath"`,
      [originalIds, await familyId()],
    );
  };
}

/**
 * The originals (of these ids) not all on the library share yet: the file of the original, of its
 * live-photo video or of their family copies is still in upload/. Asks only the database: never
 * touches the files, so checking often never wakes a sleeping share.
 */
export async function sqlOffShare(db: Db, familyId: string, originalIds: string[]): Promise<Set<string>> {
  if (!originalIds.length) return new Set();
  const rows = await db.query<{ id: string }>(
    `SELECT DISTINCT p.id
       FROM public.asset p
       JOIN public.asset o ON o.id = p.id OR o.id = p."livePhotoVideoId"
       LEFT JOIN LATERAL (
         SELECT "originalPath" FROM public.asset f
          WHERE f.checksum = o.checksum AND f."ownerId" = $2 AND f."libraryId" IS NULL
            AND f."deletedAt" IS NULL AND f.status = 'active'
          LIMIT 1) f ON true
      WHERE p.id = ANY($1::uuid[])
        AND (starts_with(o."originalPath", $3) OR starts_with(f."originalPath", $3))`,
    [originalIds, familyId, UPLOAD_PREFIX],
  );
  return new Set(rows.map((r) => r.id));
}
