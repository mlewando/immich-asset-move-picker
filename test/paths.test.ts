import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapImmichPath, onShare } from '../src/immich/paths.ts';

const lib = { mount: '/library', subdirs: ['upload', 'library', 'backups', 'encoded-video'], thumbsDir: '/data/thumbs', uploadDir: null };

test('library subdirs map under the 1 library mount', () => {
  assert.equal(mapImmichPath('/data/upload/u1/ab/cd/x.jpg', lib), '/library/upload/u1/ab/cd/x.jpg');
  assert.equal(mapImmichPath('/data/library/family-photos/2026/x.jpg', lib), '/library/library/family-photos/2026/x.jpg');
  assert.equal(mapImmichPath('/data/encoded-video/u1/ab/cd/x.mp4', lib), '/library/encoded-video/u1/ab/cd/x.mp4');
});

test('upload on its own mount (uploadDir): upload maps there, the rest stays under the library mount', () => {
  const split = { ...lib, uploadDir: '/upload' };
  assert.equal(mapImmichPath('/data/upload/u1/ab/cd/x.jpg', split), '/upload/u1/ab/cd/x.jpg');
  assert.equal(mapImmichPath('/data/upload/u1/x.jpg', { ...split, subdirs: ['library'] }), '/upload/u1/x.jpg');
  assert.equal(mapImmichPath('/data/library/family-photos/x.jpg', split), '/library/library/family-photos/x.jpg');
  assert.equal(mapImmichPath('/data/upload/../library/x.jpg', split), null);
});

test('on the share: everything, except upload when it has its own mount', () => {
  assert.equal(onShare('/data/upload/u1/x.jpg', lib), true);
  assert.equal(onShare('/data/upload/u1/x.jpg', { ...lib, uploadDir: '/upload' }), false);
  assert.equal(onShare('/data/library/family-photos/x.jpg', { ...lib, uploadDir: '/upload' }), true);
  assert.equal(onShare('/data/uploads/x.jpg', { ...lib, uploadDir: '/upload' }), true);
});

test('thumbs map to thumbsDir', () => {
  assert.equal(mapImmichPath('/data/thumbs/u1/ab/cd/x_thumbnail.webp', lib), '/data/thumbs/u1/ab/cd/x_thumbnail.webp');
  assert.equal(
    mapImmichPath('/data/thumbs/u1/x.webp', { ...lib, thumbsDir: '/dev/.data/immich/thumbs' }),
    '/dev/.data/immich/thumbs/u1/x.webp',
  );
});

test('rejects paths outside the known subdirs', () => {
  for (const p of [
    '/data/profile/u1/x.jpg', // not in PICKER_LIBRARY_SUBDIRS
    '/etc/passwd',
    '/datax/upload/x.jpg',
    'data/upload/x.jpg',
    '/data/upload', // the subdir itself, no file
    '/data/upload/',
    '/data/',
    '',
  ]) {
    assert.equal(mapImmichPath(p, lib), null, p);
  }
});

test('rejects non-normalized paths (.., ., //)', () => {
  for (const p of [
    '/data/upload/../../etc/passwd',
    '/data/upload/u1/../../thumbs/x',
    '/data/upload/./x.jpg',
    '/data/upload//x.jpg',
    '/data/../data/upload/x.jpg',
    '/data/upload/..',
  ]) {
    assert.equal(mapImmichPath(p, lib), null, p);
  }
});
