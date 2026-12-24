// The search cache (src/services/cache.js), used by dbService.search. These checks replace the
// cache tests of the removed test/index.js, which wrapped LRUCache in its own mock class and was
// never run by `npm test`; here they run against the real module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LRUCache, searchCache } from '../src/services/cache.js';

test('store and retrieve: a miss, then a hit', () => {
  const c = new LRUCache({ maxEntries: 10 });
  assert.equal(c.get('k'), null);
  c.set('k', [1, 2]);
  assert.deepEqual(c.get('k'), [1, 2]);
  const s = c.getStats();
  assert.equal(s.misses, 1);
  assert.equal(s.hits, 1);
  assert.equal(s.hitRate, '50.0%');
});

test('evicts the least recently used entry when full', () => {
  const c = new LRUCache({ maxEntries: 2 });
  c.set('a', 1); c.set('b', 2);
  c.get('a');            // a is now the most recently used
  c.set('c', 3);         // evicts b
  assert.equal(c.get('b'), null);
  assert.equal(c.get('a'), 1);
  assert.equal(c.get('c'), 3);
  assert.equal(c.getStats().evictions, 1);
  assert.equal(c.getStats().size, 2);
});

test('entries expire after their TTL', async () => {
  const c = new LRUCache({ maxEntries: 10 });
  c.set('k', 'v', 20);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(c.get('k'), null);
});

test('search cache keys are deterministic and depend on options', () => {
  const k1 = searchCache.getCacheKey('tides', { limit: 5 });
  const k2 = searchCache.getCacheKey('tides', { limit: 5 });
  const k3 = searchCache.getCacheKey('tides', { limit: 10 });
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  searchCache.set('tides', { limit: 5 }, ['r']);
  assert.deepEqual(searchCache.get('tides', { limit: 5 }).results, ['r']);
  assert.equal(searchCache.get('tides', { limit: 10 }), null);
  searchCache.clear();
});
