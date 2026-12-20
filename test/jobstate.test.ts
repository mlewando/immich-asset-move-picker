import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventOf, tileLabel } from '../public/jobstate.js';

test('history: the copy step says whether the photo was copied or already there', () => {
  const copied = (outcome: string | null) => eventOf({ type: 'step', step: 'copied', outcome }).text;
  assert.equal(copied(null), 'Copied to the family account');
  assert.equal(copied('existing'), 'Already in the family account, no copy made');
  assert.equal(copied('unknown'), 'In the family account: copied on an earlier try, or already there');
  // History from before the outcome was kept has none.
  assert.equal(eventOf({ type: 'step', step: 'copied' }).text, 'Copied to the family account');
  assert.equal(eventOf({ type: 'step', step: 'archived', outcome: null }).text, 'Original archived');
});

test('a move waiting at "archived" waits for the library share, at "linked" for thumbnails', () => {
  const waiting = (step: string) => eventOf({ type: 'waiting', step }).text;
  assert.equal(waiting('archived'), 'Waiting for Immich to file the photos on the library share');
  assert.equal(waiting('linked'), 'Waiting for Immich to make the thumbnails');
  const tile = (step: string) => tileLabel({ kind: 'move', status: 'pending', step, waitingSince: '2026-12-18T10:00:00Z', fileName: 'a.jpg' });
  assert.equal(tile('archived'), 'Move a.jpg: Waiting for the library share');
  assert.equal(tile('linked'), 'Move a.jpg: Processing thumbnails');
});

test('tile label: a done job says Done, and mentions failures only when there were any', () => {
  const done = (failures: number) => tileLabel({ kind: 'move', status: 'done', fileName: 'a.jpg', failures });
  assert.equal(done(0), 'Move a.jpg: Done');
  assert.equal(done(2), 'Move a.jpg: Done • 2× failed');
});
