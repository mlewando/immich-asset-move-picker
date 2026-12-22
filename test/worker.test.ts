// The move steps and the worker, over the real (in-memory) SQLite queue and a fake Immich.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImmichError } from '../src/immich/api.ts';
import {
  isTransient, type GiveBackPlan, type GuardResult, type LinkResult, type SourceAlbum, type VisibilityResult,
} from '../src/immich/index.ts';
import { openQueue, type Queue } from '../src/queue.ts';
import {
  checkShare, checkThumbnails, createWorker, LINK_MISMATCH, runAlbumCleanups, runGiveBack, runMove, SHARE_STALL_MS,
  THUMBNAIL_STALL_MS, type JobDeps,
} from '../src/worker.ts';

const MEMBER = '00000000-0000-4000-8000-0000000a0001';
const ok: GuardResult = { ok: true, problems: [], checkedAt: new Date() };
const bad: GuardResult = { ok: false, problems: ['Immich version 3.5.0 not supported (supported: 3.4.1, 3.4.2, 3.4.3, 4.0.0, 4.0.1)'], checkedAt: new Date() };
const silent = { info: () => {}, error: () => {} };

// Fake Immich: asset id → visibility ('missing' = not there); `units` = a picked id's originals
// (a stack), default just itself. Each original is 1 file. Records calls in order.
function fakeImmich(assets: Record<string, string>, units: Record<string, string[]> = {}) {
  const calls: string[] = [];
  const failNext: { copyToFamily?: Error; archive?: Error; delete?: Error; album?: Error } = {};
  // linkToFamily outcome per original id (default 'linked').
  const links: Record<string, LinkResult> = {};
  // Give back: family asset id → its plan (missing = "no original" refusal). family = existing ids.
  const plans: Record<string, GiveBackPlan> = {};
  const family = new Set<string>();
  // Originals whose family copy has no thumbnails yet (default: all ready).
  const noThumbs = new Set<string>();
  // Originals with a file still in upload/, off the library share (default: none).
  const notOnShare = new Set<string>();
  // Album names per asset id (default none). Not in `calls`: it only feeds the history.
  const albums: Record<string, string[]> = {};
  // Originals whose bytes the family account already has: not uploaded.
  const inFamily = new Set<string>();
  // A picked id's files and uploads when not 1 per original (a live photo's video).
  const copies: Record<string, { files: number; uploaded: number }> = {};
  // Family albums deleted in Immich (addToFamilyAlbum answers 'gone'); failNext.album: its error.
  const goneAlbums = new Set<string>();
  // Members' albums by id, as the delete rule sees them (missing = no such album).
  const sources: Record<string, SourceAlbum> = {};
  const immich: JobDeps['immich'] = {
    async addToFamilyAlbum(albumId, ids) {
      if (failNext.album) {
        const e = failNext.album;
        delete failNext.album;
        throw e;
      }
      calls.push(`album:${albumId}:${ids.join(',')}`);
      return goneAlbums.has(albumId) ? 'gone' : 'added';
    },
    async sourceAlbum(albumId) {
      return sources[albumId] ? structuredClone(sources[albumId]) : null;
    },
    async deleteSourceAlbum(albumId) {
      if (!sources[albumId] || sources[albumId].blocking.length) return false;
      calls.push(`deleteAlbum:${albumId}`);
      delete sources[albumId];
      return true;
    },
    async albumsOf(ids) {
      return [...new Set(ids.flatMap((id) => albums[id] ?? []))].sort();
    },
    async missingThumbnails(ids) {
      calls.push(`thumbs:${ids.join(',')}`);
      return new Set(ids.filter((id) => noThumbs.has(id)));
    },
    async prepareGiveBack(id) {
      calls.push(`plan:${id}`);
      if (!plans[id]) throw new Error('no original of x.jpg in any member\'s account: giving it back would delete its only copy');
      return plans[id];
    },
    async restore(ids) {
      calls.push(`restore:${ids.join(',')}`);
      return ids.map((id): VisibilityResult => {
        if (assets[id] === 'archive') return (assets[id] = 'timeline'), { id, result: 'changed' };
        if (assets[id] === 'timeline') return { id, result: 'unchanged' };
        return { id, result: 'refused', reason: `asset is ${assets[id]}` };
      });
    },
    async deleteFromFamily(ids) {
      if (failNext.delete) {
        const e = failNext.delete;
        delete failNext.delete;
        throw e;
      }
      calls.push(`delete:${ids.join(',')}`);
      for (const id of ids) family.delete(id);
    },
    async linkToFamily(ids) {
      calls.push(`link:${ids.join(',')}`);
      return ids.map((id) => links[id] ?? { id, path: `/data/upload/${id}`, result: 'linked' });
    },
    // Not in `calls`: a check, no change.
    async offShare(ids) {
      return new Set(ids.filter((id) => notOnShare.has(id)));
    },
    async copyToFamily(id) {
      calls.push(`copy:${id}`);
      if (failNext.copyToFamily) {
        const e = failNext.copyToFamily;
        delete failNext.copyToFamily;
        throw e;
      }
      if (assets[id] !== 'timeline') throw new Error(`asset is not on the member's timeline (it is ${assets[id]})`);
      const originals = units[id] ?? [id];
      const uploaded = originals.filter((o) => !inFamily.has(o));
      for (const o of uploaded) inFamily.add(o); // a repeat finds them
      return { familyAssetId: `fam-${id}`, originals, files: originals.length, uploaded: uploaded.length, ...copies[id] };
    },
    async archive(ids) {
      calls.push(`archive:${ids.join(',')}`);
      if (failNext.archive) {
        const e = failNext.archive;
        delete failNext.archive;
        throw e;
      }
      return ids.map((id): VisibilityResult => {
        if (assets[id] === 'timeline') return (assets[id] = 'archive'), { id, result: 'changed' };
        if (assets[id] === 'archive') return { id, result: 'unchanged' };
        return { id, result: 'refused', reason: `asset is ${assets[id]}` };
      });
    },
  };
  return { immich, calls, failNext, assets, links, plans, family, noThumbs, notOnShare, albums, inFamily, copies, goneAlbums, sources };
}

function setup(assets: Record<string, string>, units: Record<string, string[]> = {}) {
  const queue = openQueue(':memory:');
  const im = fakeImmich(assets, units);
  return { queue, ...im, deps: { queue, immich: im.immich } };
}
const claim = (q: Queue, id: string) => {
  q.enqueue('move', [id], { memberId: MEMBER });
  return q.claimNext()!;
};
const row = (q: Queue) => {
  const [f] = q.failed();
  return f ?? null;
};

test('move: copy, archive, hard link, each step recorded', async () => {
  const s = setup({ a: 'timeline' });
  const m = claim(s.queue, 'a');
  await runMove(s.deps, m);
  assert.deepEqual(s.calls, ['copy:a', 'archive:a', 'link:a', 'thumbs:a']);
  assert.equal(s.assets.a, 'archive');
  assert.deepEqual(s.queue.counts(), { pending: 0, running: 0, done: 1, failed: 0 });
});

test("move: the history names the originals' albums with the copy step", async () => {
  const s = setup({ p: 'timeline', b: 'timeline', c: 'timeline' }, { p: ['p', 'b'] });
  s.albums.p = ['Holidays'];
  s.albums.b = ['Garden', 'Holidays'];
  const m = claim(s.queue, 'p');
  await runMove(s.deps, m);
  const copied = s.queue.events(m.id)!.find((e) => e.type === 'step' && e.step === 'copied');
  assert.equal(copied?.message, '2 files copied • In albums: Garden, Holidays');

  const n = claim(s.queue, 'c');
  await runMove(s.deps, n);
  const plain = s.queue.events(n.id)!.find((e) => e.type === 'step' && e.step === 'copied');
  assert.equal(plain?.message, null, '1 file, no albums: no note');
});

const copiedEvent = (q: Queue, jobId: number) => {
  const e = q.events(jobId)!.find((x) => x.step === 'copied' && x.type === 'step')!;
  return [e.outcome, e.message];
};

test('move: the history tells a copy from a photo the family account already had', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  s.inFamily.add('b');
  const a = claim(s.queue, 'a');
  await runMove(s.deps, a);
  assert.deepEqual(copiedEvent(s.queue, a.id), [null, null], 'uploaded: copied');
  const b = claim(s.queue, 'b');
  await runMove(s.deps, b);
  assert.deepEqual(copiedEvent(s.queue, b.id), ['existing', null]);
});

test('move: nothing uploaded on a later try → the history does not say who made the copy', async () => {
  // After a failure tried again on its own, a Retry, and a restart.
  const later: ((q: Queue, id: number) => void)[] = [
    (q, id) => q.retryLater(id, 'Immich PUT /assets → HTTP 502', new Date(Date.now() - 1)),
    (q, id) => (q.fail(id, 'boom'), void q.retry(id)),
    (q) => void q.resetRunning(),
  ];
  for (const earlierTry of later) {
    const s = setup({ a: 'timeline' });
    s.inFamily.add('a'); // uploaded by the earlier try, or there before: the same to this one
    const m = claim(s.queue, 'a');
    earlierTry(s.queue, m.id);
    await runMove(s.deps, s.queue.claimNext()!);
    assert.deepEqual(copiedEvent(s.queue, m.id), ['unknown', null]);
  }

  // Queued before the picker kept a history: no 'queued' entry, so not known to be the 1st try.
  for (const kept of [[], [{ at: '2026-01-01T00:00:00.000Z', type: 'retried', step: 'queued', message: null, by: null, outcome: null }]] as const) {
    const old = setup({ a: 'timeline' });
    old.inFamily.add('a');
    const m = claim(old.queue, 'a');
    await runMove({ ...old.deps, queue: { ...old.queue, events: () => [...kept] } }, m);
    assert.deepEqual(copiedEvent(old.queue, m.id), ['unknown', null]);
  }

  // A later try that uploads: copied.
  const s = setup({ a: 'timeline' });
  const m = claim(s.queue, 'a');
  s.queue.retryLater(m.id, 'boom', new Date(Date.now() - 1));
  await runMove(s.deps, s.queue.claimNext()!);
  assert.deepEqual(copiedEvent(s.queue, m.id), [null, null]);
});

test('stack: the history states its files, and how many were copied where the 1st try knows', async () => {
  const stack = () => setup({ p: 'timeline', b: 'timeline', c: 'timeline' }, { p: ['p', 'b', 'c'] });

  // All uploaded.
  const a = stack();
  const all = claim(a.queue, 'p');
  await runMove(a.deps, all);
  assert.deepEqual(copiedEvent(a.queue, all.id), [null, '3 files copied']);

  // Some already there: copied, with the count of both.
  const s = stack();
  s.inFamily.add('b');
  s.albums.p = ['Holidays'];
  const m = claim(s.queue, 'p');
  await runMove(s.deps, m);
  assert.deepEqual(copiedEvent(s.queue, m.id), [null, '2 of 3 files copied, 1 already there • In album: Holidays']);

  // A later try can't tell them from its own earlier uploads: the files, not how many it copied.
  const t = stack();
  t.inFamily.add('b');
  const n = claim(t.queue, 'p');
  t.queue.retryLater(n.id, 'boom', new Date(Date.now() - 1));
  await runMove(t.deps, t.queue.claimNext()!);
  assert.deepEqual(copiedEvent(t.queue, n.id), [null, '3 files']);

  // None uploaded: already there, as for 1 photo.
  const u = stack();
  u.inFamily.add('p').add('b').add('c');
  const o = claim(u.queue, 'p');
  await runMove(u.deps, o);
  assert.deepEqual(copiedEvent(u.queue, o.id), ['existing', '3 files']);

  // None uploaded on a later try.
  const v = stack();
  v.inFamily.add('p').add('b').add('c');
  const l = claim(v.queue, 'p');
  v.queue.retryLater(l.id, 'boom', new Date(Date.now() - 1));
  await runMove(v.deps, v.queue.claimNext()!);
  assert.deepEqual(copiedEvent(v.queue, l.id), ['unknown', '3 files']);
});

test('live photo: 2 files for 1 original; its video uploaded while the still was there → copied, 1 of 2', async () => {
  const s = setup({ live: 'timeline', other: 'timeline' });
  s.copies.live = { files: 2, uploaded: 1 };
  const m = claim(s.queue, 'live');
  await runMove(s.deps, m);
  assert.deepEqual(copiedEvent(s.queue, m.id), [null, '1 of 2 files copied, 1 already there']);

  s.copies.other = { files: 2, uploaded: 2 };
  const n = claim(s.queue, 'other');
  await runMove(s.deps, n);
  assert.deepEqual(copiedEvent(s.queue, n.id), [null, '2 files copied']);
});

test('stack: every original archived; the list survives a resume', async () => {
  const s = setup({ p: 'timeline', b: 'timeline' }, { p: ['p', 'b'] });
  const m = claim(s.queue, 'p');
  s.failNext.archive = new Error('connect ECONNREFUSED');
  await assert.rejects(runMove(s.deps, m), /ECONNREFUSED/);
  s.queue.fail(m.id, 'x');
  s.queue.retry(m.id);
  const resumed = s.queue.claimNext()!;
  assert.deepEqual(resumed.originals, ['p', 'b']);
  await runMove(s.deps, resumed);
  assert.deepEqual(s.calls, ['copy:p', 'archive:p,b', 'archive:p,b', 'link:p,b', 'thumbs:p,b']);
  assert.deepEqual([s.assets.p, s.assets.b], ['archive', 'archive']);
});

test('a failure before archiving leaves the original on the timeline; resume skips the copy', async () => {
  const s = setup({ a: 'timeline' });
  const m = claim(s.queue, 'a');
  s.failNext.archive = new Error('connect ECONNREFUSED');
  await assert.rejects(runMove(s.deps, m), /ECONNREFUSED/);
  assert.equal(s.assets.a, 'timeline');

  s.queue.fail(m.id, 'x');
  s.queue.retry(m.id);
  const resumed = s.queue.claimNext()!;
  assert.deepEqual([resumed.step, resumed.familyAssetId], ['copied', 'fam-a']);
  s.calls.length = 0;
  await runMove(s.deps, resumed);
  assert.deepEqual(s.calls, ['archive:a', 'link:a', 'thumbs:a']);
  assert.equal(s.queue.counts().done, 1);
});

test('link: a mismatch fails the move (archived, files kept twice), counts it; retry links again', async () => {
  const s = setup({ a: 'timeline' });
  const m = claim(s.queue, 'a');
  s.links.a = { id: 'a', path: '/data/upload/a', result: 'mismatch', reason: 'size differs (original 10, family 11 bytes)' };
  await assert.rejects(runMove(s.deps, m), /not linked: size differs/);
  assert.equal(s.assets.a, 'archive');
  assert.equal(s.queue.counter(LINK_MISMATCH), 1);

  s.queue.fail(m.id, 'x');
  s.queue.retry(m.id);
  const resumed = s.queue.claimNext()!;
  assert.equal(resumed.step, 'archived');
  delete s.links.a;
  s.calls.length = 0;
  await runMove(s.deps, resumed);
  assert.deepEqual(s.calls, ['link:a', 'thumbs:a']);
  assert.equal(s.queue.counts().done, 1);
});

test('link: a missing file fails without counting a mismatch', async () => {
  const s = setup({ a: 'timeline' });
  const m = claim(s.queue, 'a');
  s.links.a = { id: 'a', path: '/data/upload/a', result: 'failed', reason: 'file not found' };
  await assert.rejects(runMove(s.deps, m), /not linked: file not found/);
  assert.equal(s.queue.counter(LINK_MISMATCH), 0);
});

test('resume after archive but before "archived" was recorded: unchanged is fine, move completes', async () => {
  const s = setup({ a: 'archive' });
  const m = claim(s.queue, 'a');
  s.queue.advance(m.id, { step: 'copied', familyAssetId: 'fam-a' });
  await runMove(s.deps, { ...m, step: 'copied' });
  assert.equal(s.queue.counts().done, 1);
});

test("archive refused (member trashed it meanwhile) → Immich's reason", async () => {
  const s = setup({ a: 'timeline' });
  const m = claim(s.queue, 'a');
  s.queue.advance(m.id, { step: 'copied', familyAssetId: 'fam-a' });
  s.assets.a = 'locked';
  await assert.rejects(runMove(s.deps, { ...m, step: 'copied' }), /asset is locked/);
});

test('worker: drains in order; a refused move is recorded failed, the rest continue', async () => {
  const s = setup({ a: 'timeline', b: 'archive', c: 'timeline' });
  s.queue.enqueue('move', ['a', 'b', 'c'], { memberId: MEMBER });
  let guardCalls = 0;
  const wk = createWorker({ ...s.deps, guard: async () => (guardCalls++, ok), log: silent });
  wk.kick();
  await wk.idle();
  assert.deepEqual(s.queue.counts(), { pending: 0, running: 0, done: 2, failed: 1 });
  assert.equal(row(s.queue)!.sourceAssetId, 'b');
  assert.match(row(s.queue)!.error!, /not on the member's timeline \(it is archive\)/);
  assert.equal(guardCalls, 4, 'guard before each move + the final empty check');
});

test('worker: a failed guard pauses it, nothing is claimed', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  const wk = createWorker({ ...s.deps, guard: async () => bad, log: silent });
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.counts().pending, 1);
  assert.deepEqual(wk.state(), { running: false, paused: true, pausedReason: bad.problems });
});

test('worker: paused, it checks again on its own and goes on once the guard passes', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  let guard = bad;
  const logged: string[] = [];
  const log = { info: (m: string) => void logged.push(m), error: (m: string) => void logged.push(m) };
  const wk = createWorker({ ...s.deps, guard: async () => guard, log, recheckMs: 20 });
  wk.kick();
  await wk.idle();
  assert.equal(wk.state().paused, true);
  await sleep(70); // a few checks while still paused
  assert.deepEqual(logged, [`worker paused: ${bad.problems[0]}`], 'logged once, not at every check');
  guard = ok;
  for (let i = 0; i < 50 && s.queue.counts().done === 0; i++) await sleep(10);
  await wk.idle();
  assert.equal(s.queue.counts().done, 1, 'no outside kick needed');
  assert.equal(wk.state().paused, false);
  assert.deepEqual(logged.slice(1), ['worker resumed', 'move 1 done: a']);
});

test('worker: only the paused worker\'s own timed checks are quick; a slow Immich resumes on a full one', async () => {
  const s = setup({});
  const quick: boolean[] = [];
  // Down at the 1st check; then up, but answering slower than a quick check waits.
  const guard = async (o: { quick: boolean }) => {
    quick.push(o.quick);
    return quick.length === 1 || o.quick ? bad : ok;
  };
  const wk = createWorker({ ...s.deps, guard, log: silent, recheckMs: 20 });
  wk.kick(); // 1st check (full) finds Immich down: paused
  await wk.idle();
  for (let i = 0; i < 50 && quick.length < 3; i++) await sleep(10);
  assert.deepEqual(quick.slice(0, 3), [false, true, true], 'timed checks while paused are quick');
  assert.equal(wk.state().paused, true, 'quick checks miss a slow Immich');
  const state = await wk.recheck(); // Check again: full
  assert.equal(state.paused, false);
  assert.equal(quick.at(-1), false);
  await wk.idle();
});

test('worker: the next check while paused counts from the start of the last one', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  let guard = bad;
  const starts: number[] = [];
  const slowGuard = async () => {
    starts.push(Date.now());
    await sleep(200); // a check that times out
    return guard;
  };
  const wk = createWorker({ ...s.deps, guard: slowGuard, log: silent, recheckMs: 300 });
  wk.kick();
  for (let i = 0; i < 100 && starts.length < 2; i++) await sleep(10);
  guard = ok;
  assert.ok(starts[1]! - starts[0]! < 450, `2nd check ${starts[1]! - starts[0]!} ms after the 1st began (not 500)`);
  for (let i = 0; i < 100 && s.queue.counts().done === 0; i++) await sleep(10);
  await wk.idle();
});

test('worker: a drain that throws is not retried on a timer', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  let calls = 0;
  const guard = async () => {
    calls++;
    return ok;
  };
  const queue = {
    ...s.queue,
    claimNext: () => {
      throw new Error('SQLITE_IOERR');
    },
  };
  const wk = createWorker({ ...s.deps, queue, guard, log: silent, recheckMs: 20 });
  wk.kick();
  await wk.idle();
  await sleep(100);
  assert.equal(calls, 1, 'a broken disk waits for the next kick');
});

test('worker: the timer firing during a run adds no check right after it', async () => {
  const s = setup({});
  const quick: boolean[] = [];
  const guard = async (o: { quick: boolean }) => {
    quick.push(o.quick);
    await sleep(100); // slower than recheckMs: the timer fires during it
    return bad;
  };
  const wk = createWorker({ ...s.deps, guard, log: silent, recheckMs: 20 });
  wk.kick(); // pauses
  await wk.idle();
  wk.kick(); // a run whose guard outlasts the timer
  await wk.idle();
  for (let i = 0; i < 50 && quick.length < 3; i++) await sleep(10);
  assert.equal(quick[2], true, 'the next check is the timer\'s quick one, not a full one at once');
  await wk.idle();
});

test('worker: the timer\'s quick check doesn\'t leak into Check again', async () => {
  const s = setup({});
  let calls = 0;
  // Down for the first 2 checks; then up, but slower than a quick check waits.
  const guard = async (o: { quick: boolean }) => {
    calls++;
    await sleep(100); // slower than recheckMs: the timer fires during it
    return calls <= 2 || o.quick ? bad : ok;
  };
  const wk = createWorker({ ...s.deps, guard, log: silent, recheckMs: 20 });
  wk.kick(); // pauses
  await wk.idle();
  wk.kick(); // a run whose guard outlasts the timer
  await sleep(50);
  const state = await wk.recheck(); // queued behind that run's guard
  assert.equal(state.paused, false, 'Check again ran full and found Immich up');
  await wk.idle();
});

test('worker: Check again says whether a step was still running when it passed', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const immich = { ...s.immich, copyToFamily: async (id: string) => (await gate, s.immich.copyToFamily(id)) };
  let up = false;
  const wk = createWorker({ ...s.deps, immich, guard: async () => (up ? ok : bad), log: silent, recheckMs: 60_000 });
  wk.kick();
  await wk.idle(); // paused
  up = true;
  assert.equal((await wk.recheck()).running, false, 'idle when the check passed: moves resumed');
  assert.equal((await wk.recheck()).running, true, 'the copy it started is still stuck');
  release();
  await wk.idle();
});

test('worker: on resume, jobs waiting for an automatic retry are tried at once, attempts kept', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  s.failNext.copyToFamily = dropped();
  let guard = ok;
  const wk = createWorker({ ...s.deps, guard: async () => guard, log: silent, retryDelaysMs: [60_000], recheckMs: 60_000 });
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.retrying(), 1, 'Immich dropped the upload: tried again in 1 min');

  // Still up: a check that passes changes nothing.
  await wk.recheck();
  await wk.idle();
  assert.equal(s.queue.retrying(), 1, 'not due early without a pause');

  guard = bad;
  await wk.recheck();
  assert.equal(s.queue.retrying(), 1, 'not while paused');
  guard = ok;
  const state = await wk.recheck();
  assert.equal(state.paused, false);
  await wk.idle();
  const [job] = s.queue.list('done').jobs;
  assert.ok(job, 'done right after the resume');
  assert.equal(job.failures, 1);
});

test('worker: Check again on an idle worker that finds it paused keeps checking on its own', async () => {
  const s = setup({ a: 'timeline' });
  let guard = bad;
  const wk = createWorker({ ...s.deps, guard: async () => guard, log: silent, recheckMs: 20 });
  assert.equal((await wk.recheck()).paused, true);
  s.queue.enqueue('move', ['a'], { memberId: MEMBER }); // queued earlier, kick lost while paused
  guard = ok;
  for (let i = 0; i < 50 && s.queue.counts().done === 0; i++) await sleep(10);
  await wk.idle();
  assert.equal(s.queue.counts().done, 1, 'no outside kick needed');
});

test('worker: guard runs never overlap, so an older failing check cannot undo a newer pass', async () => {
  const s = setup({});
  const results = [bad, ok];
  const delays = [40, 0]; // the 1st (failing) check is the slow one
  let active = 0;
  let overlapped = false;
  const guard = async () => {
    const i = 2 - results.length;
    active++;
    if (active > 1) overlapped = true;
    await sleep(delays[i]!);
    active--;
    return results.shift() ?? ok;
  };
  const wk = createWorker({ ...s.deps, guard, log: silent, recheckMs: 60_000 });
  wk.kick(); // drain's check: slow, fails
  await sleep(5);
  const state = await wk.recheck(); // Check again meanwhile: passes
  await wk.idle();
  assert.equal(overlapped, false);
  assert.equal(state.paused, false);
  assert.equal(wk.state().paused, false, 'the slow failure did not land last');
});

test('worker: recheck calls made together share 1 guard run', async () => {
  const s = setup({});
  let calls = 0;
  const wk = createWorker({
    ...s.deps,
    guard: async () => (calls++, await sleep(10), bad),
    log: silent,
    recheckMs: 60_000,
  });
  const [a, b] = await Promise.all([wk.recheck(), wk.recheck()]);
  assert.equal(calls, 1);
  assert.deepEqual([a.paused, b.paused], [true, true]);
  await wk.recheck();
  assert.equal(calls, 2, 'a later call runs its own');
});

test('worker: a kick during a drain is not lost', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent });
  wk.kick();
  s.queue.enqueue('move', ['b'], { memberId: MEMBER }); // while the 1st drain runs
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.counts().done, 2);
});

test('worker: retry puts a failed move back and it completes', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  s.failNext.copyToFamily = new Error('Immich POST /assets → HTTP 502');
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent });
  wk.kick();
  await wk.idle();
  const failed = row(s.queue)!;
  assert.equal(failed.error, 'Immich POST /assets → HTTP 502');
  assert.equal(s.queue.retry(failed.id), true);
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.counts().done, 1);
});

// --- waiting for Immich's thumbnails ------------------------------------------------------------
// Moves a, b, … up to 'linked' with no thumbnails yet: all waiting.
const waitingMoves = async (s: ReturnType<typeof setup>, ids: string[]) => {
  for (const id of ids) {
    s.noThumbs.add(id);
    const m = claim(s.queue, id);
    assert.equal(await runMove(s.deps, m), 'waiting');
    s.queue.wait(m.id);
  }
  s.calls.length = 0;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('thumbnails not ready: the move waits at "linked", not claimed again; once ready it is done', async () => {
  const s = setup({ a: 'timeline' });
  await waitingMoves(s, ['a']);
  assert.equal(s.queue.claimNext(), null);
  assert.equal(s.queue.unfinishedAtStep('linked'), 1);
  assert.equal((await checkThumbnails(s.deps)).done.length, 0);
  assert.deepEqual(s.queue.counts(), { pending: 1, running: 0, done: 0, failed: 0 });

  s.noThumbs.delete('a');
  s.calls.length = 0;
  assert.equal((await checkThumbnails(s.deps)).done.length, 1);
  assert.deepEqual(s.calls, ['thumbs:a'], 'no copy, archive or link again');
  assert.deepEqual(s.queue.counts(), { pending: 0, running: 0, done: 1, failed: 0 });
  assert.equal(s.queue.unfinishedAtStep('linked'), 0);
});

test('thumbnails: all waiting moves checked in 1 Immich call; each done on its own', async () => {
  const s = setup({ a: 'timeline', p: 'timeline', b2: 'timeline' }, { p: ['p', 'b2'] });
  await waitingMoves(s, ['a', 'p']);
  s.noThumbs.add('b2');
  s.noThumbs.delete('a');
  s.noThumbs.delete('p');
  assert.equal((await checkThumbnails(s.deps)).done.length, 1);
  assert.deepEqual(s.calls, ['thumbs:a,p,b2']);
  assert.deepEqual(s.queue.waiting().map((j) => j.sourceAssetId), ['p'], 'the stack waits for all its copies');
});

test('thumbnails: a long wait is fine while other moves get theirs; no progress at all → failed', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  await waitingMoves(s, ['a', 'b']);
  await sleep(100);
  s.noThumbs.delete('b');
  // a has waited ~150 ms > 120, but b got its thumbnails just now: Immich is busy, not stuck.
  assert.equal((await checkThumbnails(s.deps, { now: Date.now() + 50, stallMs: 120 })).done.length, 1);
  assert.deepEqual(s.queue.waiting().map((j) => j.sourceAssetId), ['a']);

  await checkThumbnails(s.deps, { now: Date.now() + THUMBNAIL_STALL_MS + 1000 });
  assert.match(row(s.queue)!.error!, /no thumbnails for 30 min/);
  assert.equal(row(s.queue)!.step, 'linked');
});

test('thumbnails: time before `since` (a pause, the picker not running) is not counted as a stall', async () => {
  const s = setup({ a: 'timeline' });
  await waitingMoves(s, ['a']);
  const now = Date.now() + THUMBNAIL_STALL_MS + 60_000; // waited 31 min, but Immich was down for 30 of them
  await checkThumbnails(s.deps, { now, since: now - 60_000 });
  assert.equal(row(s.queue), null);
  assert.deepEqual(s.queue.waiting().map((j) => j.sourceAssetId), ['a']);
  await checkThumbnails(s.deps, { now, since: now - THUMBNAIL_STALL_MS - 1000 });
  assert.match(row(s.queue)!.error!, /no thumbnails for 30 min/, 'a stall after the resume still fails');
});

test('worker: its start counts as a resume for the stall clock', async () => {
  const s = setup({ a: 'timeline' });
  await waitingMoves(s, ['a']);
  const realNow = Date.now;
  Date.now = () => realNow() + THUMBNAIL_STALL_MS + 1000; // the picker was off past the stall time
  try {
    const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent, waitCheckMs: 0 });
    wk.kick();
    await wk.idle();
  } finally {
    Date.now = realNow;
  }
  assert.equal(row(s.queue), null, 'still waiting, not failed');
});

test('thumbnails: Retry after a stall checks again without redoing the move', async () => {
  const s = setup({ a: 'timeline' });
  await waitingMoves(s, ['a']);
  await checkThumbnails(s.deps, { now: Date.now() + THUMBNAIL_STALL_MS + 1000 });
  const failed = row(s.queue)!;
  assert.equal(s.queue.retry(failed.id), true);
  const resumed = s.queue.claimNext()!;
  assert.deepEqual([resumed.step, resumed.waitingSince], ['linked', null], 'the wait starts afresh');
  s.noThumbs.delete('a');
  s.calls.length = 0;
  assert.equal(await runMove(s.deps, resumed), 'done');
  assert.deepEqual(s.calls, ['thumbs:a']);
});

test('worker: moves waiting for thumbnails do not hold up the next job; a later check finishes them', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  s.noThumbs.add('a');
  s.queue.enqueue('move', ['a', 'b'], { memberId: MEMBER });
  const logged: string[] = [];
  const log = { info: (m: string) => void logged.push(m), error: (m: string) => void logged.push(m) };
  const wk = createWorker({ ...s.deps, guard: async () => ok, log, waitCheckMs: 0 });
  wk.kick();
  await wk.idle();
  assert.deepEqual(s.queue.counts(), { pending: 1, running: 0, done: 1, failed: 0 });
  assert.deepEqual(logged, ['move 2 done: b']);
  s.noThumbs.delete('a');
  wk.kick();
  await wk.idle();
  assert.deepEqual(s.queue.counts(), { pending: 0, running: 0, done: 2, failed: 0 });
  assert.deepEqual(logged, ['move 2 done: b', 'move 1 done: a'], 'a move finished by the check is logged too');
});

test('worker: a move failed by the thumbnail check is logged', async () => {
  const s = setup({ a: 'timeline' });
  await waitingMoves(s, ['a']);
  const logged: string[] = [];
  const log = { info: (m: string) => void logged.push(m), error: (m: string) => void logged.push(m) };
  const wk = createWorker({ ...s.deps, guard: async () => ok, log, waitCheckMs: 0 });
  const realNow = Date.now;
  Date.now = () => realNow() + THUMBNAIL_STALL_MS + 1000;
  try {
    wk.kick();
    await wk.idle();
  } finally {
    Date.now = realNow;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /^move 1 failed: Immich made no thumbnails for 30 min/);
});

// --- waiting for the library share (upload/ on its own mount) -----------------------------------
// Moves a, b, … up to 'archived' with a file still in upload/: all waiting.
const shareMoves = async (s: ReturnType<typeof setup>, ids: string[]) => {
  for (const id of ids) {
    s.notOnShare.add(id);
    const m = claim(s.queue, id);
    assert.equal(await runMove(s.deps, m), 'waiting');
    s.queue.wait(m.id);
  }
  s.calls.length = 0;
};

test('share: a file still in upload/ → linked early, the move waits at "archived"; on the share it links again', async () => {
  const s = setup({ a: 'timeline' });
  s.notOnShare.add('a');
  const m = claim(s.queue, 'a');
  assert.equal(await runMove(s.deps, m), 'waiting');
  assert.deepEqual(s.calls, ['copy:a', 'archive:a', 'link:a'], 'linked early anyway');
  s.queue.wait(m.id);
  assert.equal(s.queue.claimNext(), null, 'not claimed while waiting');
  assert.equal(s.queue.waitingAt('archived'), 1);
  assert.deepEqual(await checkShare(s.deps), { ready: [], failed: [] });

  s.notOnShare.delete('a');
  s.calls.length = 0;
  assert.equal((await checkShare(s.deps)).ready.length, 1);
  const again = s.queue.claimNext()!;
  assert.deepEqual([again.step, again.waitingSince], ['archived', null]);
  assert.equal(await runMove(s.deps, again), 'done');
  assert.deepEqual(s.calls, ['link:a', 'thumbs:a'], 'no copy or archive again');
  assert.deepEqual(
    s.queue.events(m.id)!.filter((e) => e.type === 'waiting').map((e) => e.step),
    ['archived'],
  );
});

test('share: a pair on 2 filesystems (pending) waits like a file off the share', async () => {
  const s = setup({ a: 'timeline' });
  s.links.a = { id: 'a', path: '/data/upload/a', result: 'pending', reason: 'not on the library share yet' };
  const m = claim(s.queue, 'a');
  assert.equal(await runMove(s.deps, m), 'waiting');
  assert.equal(s.queue.failed().length, 0);
  assert.equal(s.queue.counter(LINK_MISMATCH), 0);
});

test('share: no wait when every file is on the share (upload/ on the share, as before)', async () => {
  const s = setup({ a: 'timeline' });
  assert.equal(await runMove(s.deps, claim(s.queue, 'a')), 'done');
  assert.equal(s.queue.waitingAt('archived'), 0);
});

test('share: waiting moves are not taken for thumbnail waits, nor the other way round', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  await shareMoves(s, ['a']);
  await waitingMoves(s, ['b']);
  s.notOnShare.delete('a');
  assert.deepEqual((await checkThumbnails(s.deps)).done, []);
  assert.deepEqual((await checkShare(s.deps)).ready.map((j) => j.sourceAssetId), ['a']);
});

test('share: a long wait is fine while other moves get there; none for 24 h → failed; Retry waits again', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  await shareMoves(s, ['a', 'b']);
  await sleep(100);
  s.notOnShare.delete('b');
  await checkShare(s.deps);
  await runMove(s.deps, s.queue.claimNext()!); // b links on the share: progress
  // a has waited ~150 ms > 120, but b got there just now: Immich files, just slowly.
  await checkShare(s.deps, { now: Date.now() + 50, stallMs: 120 });
  assert.equal(s.queue.failed().length, 0);

  await checkShare(s.deps, { now: Date.now() + SHARE_STALL_MS + 1000 });
  const failed = row(s.queue)!;
  assert.match(failed.error!, /filed no photos on the library share for 24 h/);
  assert.equal(failed.step, 'archived');

  assert.equal(s.queue.retry(failed.id), true);
  assert.equal(await runMove(s.deps, s.queue.claimNext()!), 'waiting');
});

test('worker: a move waiting for the share does not hold up the next job; a later check finishes it', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  s.notOnShare.add('a');
  s.queue.enqueue('move', ['a', 'b'], { memberId: MEMBER });
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent, waitCheckMs: 0 });
  wk.kick();
  await wk.idle();
  assert.deepEqual(s.queue.counts(), { pending: 1, running: 0, done: 1, failed: 0 });
  s.notOnShare.delete('a');
  wk.kick();
  await wk.idle();
  assert.deepEqual(s.queue.counts(), { pending: 0, running: 0, done: 2, failed: 0 });
});

// --- give back -----------------------------------------------------------------------------------
const claimGiveBack = (q: Queue, id: string) => {
  q.enqueue('giveback', [id]);
  return q.claimNext()!;
};

test('give back: originals restored first, then the family files deleted', async () => {
  const s = setup({ o1: 'archive', o2: 'timeline' });
  s.plans.f = { familyIds: ['f', 'fv'], originals: ['o1', 'o2'] };
  const m = claimGiveBack(s.queue, 'f');
  assert.equal(m.kind, 'giveback');
  await runGiveBack(s.deps, m);
  assert.deepEqual(s.calls, ['plan:f', 'restore:o1,o2', 'delete:f,fv']);
  assert.deepEqual([s.assets.o1, s.assets.o2], ['timeline', 'timeline']);
  assert.deepEqual(s.queue.counts('giveback'), { pending: 0, running: 0, done: 1, failed: 0 });
});

test('give back: no original → refused before anything is written', async () => {
  const s = setup({});
  const m = claimGiveBack(s.queue, 'f');
  await assert.rejects(runGiveBack(s.deps, m), /would delete its only copy/);
  assert.deepEqual(s.calls, ['plan:f']);
});

test('give back: a failed delete resumes with the recorded family files (no new plan)', async () => {
  const s = setup({ o1: 'archive' });
  s.plans.f = { familyIds: ['f'], originals: ['o1'] };
  const m = claimGiveBack(s.queue, 'f');
  s.failNext.delete = new Error('Immich DELETE /assets → HTTP 500');
  await assert.rejects(runGiveBack(s.deps, m), /HTTP 500/);
  assert.equal(s.assets.o1, 'timeline', 'original already back');

  s.queue.fail(m.id, 'x');
  s.queue.retry(m.id);
  const resumed = s.queue.claimNext()!;
  assert.deepEqual([resumed.step, resumed.familyIds, resumed.originals], ['restored', ['f'], ['o1']]);
  s.calls.length = 0;
  await runGiveBack(s.deps, resumed);
  assert.deepEqual(s.calls, ['delete:f']);
});

test('worker: runs moves and give backs from the same queue', async () => {
  const s = setup({ a: 'timeline', o: 'archive' });
  s.plans.f = { familyIds: ['f'], originals: ['o'] };
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  s.queue.enqueue('giveback', ['f']);
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent });
  wk.kick();
  await wk.idle();
  assert.deepEqual([s.queue.counts('move').done, s.queue.counts('giveback').done], [1, 1]);
});

// --- transient failures ---------------------------------------------------------------------------
const dropped = () => new ImmichError('Immich POST /assets: fetch failed (UND_ERR_SOCKET other side closed)', 0);

test('worker: a transient failure is tried again on its own; the history keeps it', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  s.failNext.copyToFamily = dropped();
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent, retryDelaysMs: [0] });
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.counts().done, 1);
  const [job] = s.queue.list('done').jobs;
  assert.equal(job!.failures, 1);
  assert.deepEqual(
    s.queue.events(job!.id)!.filter((e) => e.type === 'retrying').map((e) => e.message),
    ['Immich POST /assets: fetch failed (UND_ERR_SOCKET other side closed)'],
  );
});

test('worker: a transient failure waits for its delay; after the last one the job fails', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  s.immich.copyToFamily = async () => {
    throw dropped();
  };
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent, retryDelaysMs: [0, 0] });
  wk.kick();
  await wk.idle();
  const failed = row(s.queue)!;
  assert.match(failed.error!, /fetch failed/);
  assert.equal(failed.attempts, 2, '1st try + 2 retries');

  // A delay in the future: pending, not claimed until then.
  s.queue.retry(failed.id);
  const later = createWorker({ ...s.deps, guard: async () => ok, log: silent, retryDelaysMs: [60_000] });
  later.kick();
  await later.idle();
  assert.deepEqual([s.queue.counts().pending, s.queue.retrying()], [1, 1]);
});

test('worker: a refusal is not retried', async () => {
  const s = setup({ a: 'trash' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER });
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent, retryDelaysMs: [0] });
  wk.kick();
  await wk.idle();
  assert.equal(row(s.queue)!.attempts, 0);
});

test('link: a file moved meanwhile is transient, a mismatch is not', async () => {
  const s = setup({ a: 'timeline' });
  const m = claim(s.queue, 'a');
  s.links.a = { id: 'a', path: '/data/upload/a', result: 'failed', reason: 'file not found', transient: true };
  const moved = await runMove(s.deps, m).catch((e: unknown) => e);
  assert.equal(isTransient(moved), true);

  s.links.a = { id: 'a', path: '/data/upload/a', result: 'mismatch', reason: 'size differs' };
  const differs = await runMove(s.deps, { ...m, step: 'archived' }).catch((e: unknown) => e);
  assert.equal(isTransient(differs), false);
});

// --- Moves into a family album, and deleting the source album ---------------------------------
const TRIP = { id: '00000000-0000-4000-8000-0000000a1b01', name: 'Trip' };
const SRC = '00000000-0000-4000-8000-0000000a1b02';
const GARDEN = { albumId: SRC, albumName: 'Garden' };
const source = (over: Partial<SourceAlbum> = {}): SourceAlbum => ({
  id: SRC, name: 'Garden', ownerName: 'Anna', blocking: [], sharedWith: [], links: 0, comments: 0, ...over,
});
const albumEvents = (q: Queue, id: number) =>
  q.events(id)!.filter((e) => e.type === 'album').map((e) => [e.outcome, e.message]);

test('move into an album: the family copy goes in after the copy, before the archive', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, album: TRIP });
  const m = s.queue.claimNext()!;
  await runMove(s.deps, m);
  assert.deepEqual(s.calls, ['copy:a', `album:${TRIP.id}:fam-a`, 'archive:a', 'link:a', 'thumbs:a']);
  const albumed = s.queue.events(m.id)!.find((e) => e.step === 'albumed');
  assert.deepEqual([albumed?.type, albumed?.message, albumed?.outcome], ['step', 'Album «Trip»', null]);
});

test('move into an album: a stack goes in by its primary (as Immich does), once', async () => {
  const s = setup({ p: 'timeline', b: 'timeline' }, { p: ['p', 'b'] });
  s.queue.enqueue('move', ['p'], { memberId: MEMBER, album: TRIP });
  await runMove(s.deps, s.queue.claimNext()!);
  assert.deepEqual(s.calls.filter((c) => c.startsWith('album:')), [`album:${TRIP.id}:fam-p`]);
});

test('move into an album deleted meanwhile: not added, the move goes on and says so', async () => {
  const s = setup({ a: 'timeline' });
  s.goneAlbums.add(TRIP.id);
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, album: TRIP });
  const m = s.queue.claimNext()!;
  assert.equal(await runMove(s.deps, m), 'done');
  assert.equal(s.assets.a, 'archive');
  const albumed = s.queue.events(m.id)!.find((e) => e.step === 'albumed');
  assert.equal(albumed?.outcome, 'gone');
});

test('move into an album refused by Immich: fails before the archive; Retry adds it, copies nothing again', async () => {
  const s = setup({ a: 'timeline' });
  s.failNext.album = new Error('not added to the album: no_permission');
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, album: TRIP });
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent, retryDelaysMs: [0] });
  wk.kick();
  await wk.idle();
  const f = row(s.queue)!;
  assert.deepEqual([f.step, f.error, f.attempts], ['copied', 'not added to the album: no_permission', 0], 'a refusal: not retried on its own');
  assert.equal(s.assets.a, 'timeline', 'the original stays on the timeline');
  s.queue.retry(f.id);
  wk.kick();
  await wk.idle();
  assert.deepEqual(s.calls, ['copy:a', `album:${TRIP.id}:fam-a`, 'archive:a', 'link:a', 'thumbs:a']);
});

test('move into an album: a resume after the album step does not add it again', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, album: TRIP });
  const m = s.queue.claimNext()!;
  s.queue.advance(m.id, { step: 'albumed', familyAssetId: 'fam-a', originals: ['a'] });
  await runMove(s.deps, { ...m, step: 'albumed', familyAssetId: 'fam-a', originals: ['a'] });
  assert.deepEqual(s.calls, ['archive:a', 'link:a', 'thumbs:a']);
});

test("album cleanup: nothing left on a timeline → deleted, with what went, in the newest job's history", async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  s.sources[SRC] = source({ sharedWith: ['Bob'], links: 1, comments: 2 });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, cleanup: GARDEN });
  s.queue.enqueue('move', ['b'], { memberId: MEMBER, cleanup: GARDEN });
  assert.equal(s.queue.openCleanups().length, 1, 'the same album: 1 request');
  assert.equal(await runAlbumCleanups(s.deps), 1);
  assert.deepEqual(s.calls, [`deleteAlbum:${SRC}`]);
  assert.deepEqual(s.queue.openCleanups(), []);
  assert.deepEqual(albumEvents(s.queue, 1), []);
  assert.deepEqual(albumEvents(s.queue, 2), [
    ['deleted', "Anna's album «Garden» deleted, with its sharing with Bob, 1 shared link, comments and likes (2)"],
  ]);
});

test('album cleanup: photos left that were not moved → kept and closed for good', async () => {
  const s = setup({ a: 'timeline' });
  s.sources[SRC] = source({ blocking: [{ id: 'x', primaryId: null }, { id: 'y', primaryId: null }] });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, cleanup: GARDEN });
  assert.equal(await runAlbumCleanups(s.deps), 1);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(albumEvents(s.queue, 1), [['kept', "Anna's album «Garden» kept: 2 photos still on the timeline"]]);
  s.sources[SRC]!.blocking = [];
  assert.equal(await runAlbumCleanups(s.deps), 0, 'a later archive deletes nothing');
  assert.ok(s.sources[SRC]);
});

test('album cleanup: a photo left with a failed move (also by its stack) → stays open; deleted once Retry moved it', async () => {
  const s = setup({ p: 'trash' });
  s.queue.enqueue('move', ['p'], { memberId: MEMBER, cleanup: GARDEN });
  s.queue.fail(s.queue.claimNext()!.id, 'asset is trash');
  // A non-primary stack member of the failed move is what is left in the album.
  s.sources[SRC] = source({ blocking: [{ id: 'm', primaryId: 'p' }] });
  assert.equal(await runAlbumCleanups(s.deps), 0);
  assert.equal(s.queue.openCleanups().length, 1);
  s.sources[SRC]!.blocking = [];
  assert.equal(await runAlbumCleanups(s.deps), 1);
  assert.deepEqual(s.calls, [`deleteAlbum:${SRC}`]);
});

test('album cleanup: album already gone → closed, says so', async () => {
  const s = setup({ a: 'timeline' });
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, cleanup: GARDEN });
  assert.equal(await runAlbumCleanups(s.deps), 1);
  assert.deepEqual(albumEvents(s.queue, 1), [['gone', 'Album «Garden» no longer exists']]);
});

test('worker: album cleanups wait until no job is pending or running', async () => {
  const s = setup({ a: 'timeline', b: 'timeline' });
  s.sources[SRC] = source();
  s.noThumbs.add('a');
  s.queue.enqueue('move', ['a', 'b'], { memberId: MEMBER, cleanup: GARDEN });
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent, waitCheckMs: 0 });
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.counts().pending, 1, 'a waits for its thumbnails');
  assert.ok(s.sources[SRC], 'not deleted while a move is pending');
  s.noThumbs.delete('a');
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.counts().done, 2);
  assert.equal(s.sources[SRC], undefined, 'deleted once the queue is empty');
});

test('worker: a failed job does not hold back album cleanups', async () => {
  const s = setup({ a: 'trash' });
  s.sources[SRC] = source();
  s.queue.enqueue('move', ['a'], { memberId: MEMBER, cleanup: GARDEN });
  const wk = createWorker({ ...s.deps, guard: async () => ok, log: silent });
  wk.kick();
  await wk.idle();
  assert.equal(s.queue.counts().failed, 1);
  assert.equal(s.sources[SRC], undefined);
});
