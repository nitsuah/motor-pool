/**
 * Unit tests for modules/event-bus.js
 */
import assert from 'node:assert/strict';
import { eventBus } from '../modules/event-bus.js';

// Helper to get ISO time N seconds from now
const isoIn = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();

// ── Case 1: emit and getAll / getByType ──────────────────────────────────────────
const e1 = eventBus.emit('unit_a');
assert.ok(e1.event_id && typeof e1.event_id === 'string', 'emit returns event with non-empty event_id');
assert.strictEqual(e1.event_type, 'unit_a', 'event_type matches');
assert.strictEqual(e1.user_id, 'anonymous', 'user_id defaults to anonymous');
assert.strictEqual(e1.session_id, null, 'session_id defaults to null');
assert.strictEqual(e1.channel, null, 'channel defaults to null');
assert.deepStrictEqual(e1.metadata, {}, 'metadata defaults to empty object');
assert.ok(eventBus.getAll().some(ev => ev.event_id === e1.event_id), 'getAll includes emitted event');

const e2 = eventBus.emit('unit_b', { session_id: 's1', user_id: 'u1', model: 'm', metadata: { k: 1 } });
assert.strictEqual(e2.session_id, 's1', 'session_id kept');
assert.strictEqual(e2.user_id, 'u1', 'user_id kept');
assert.strictEqual(e2.model, 'm', 'model kept');
assert.deepStrictEqual(e2.metadata, { k: 1 }, 'metadata kept');
assert.deepStrictEqual(eventBus.getByType('unit_b'), [e2], 'getByType returns only matching events');

// ── Case 2: getSince ──────────────────────────────────────────────────────────────
const pastIso = isoIn(-60);
const futureIso = isoIn(60);
assert.ok(eventBus.getSince(pastIso).some(ev => ev.event_id === e1.event_id), 'getSince(past) includes first event');
assert.ok(!eventBus.getSince(futureIso).some(ev => ev.event_id === e1.event_id), 'getSince(future) excludes first event');

// ── Case 3: subscribe / unsubscribe / throwing subscriber ────────────────────────
const received = [];
const unsub1 = eventBus.subscribe((ev) => received.push(ev));
eventBus.emit('unit_c');
assert.strictEqual(received.length, 1, 'first subscriber receives event');
assert.strictEqual(received[0].event_type, 'unit_c', 'subscriber receives correct event');

let throwCount = 0;
const unsub2 = eventBus.subscribe(() => { throwCount++; throw new Error('boom'); });
eventBus.emit('unit_d');
assert.strictEqual(received.length, 2, 'first subscriber still receives after throwing subscriber');
assert.strictEqual(throwCount, 1, 'throwing subscriber was called');

unsub1();
unsub2();
eventBus.emit('unit_e');
assert.strictEqual(received.length, 2, 'no further events after unsubscribe');

// ── Case 4: subscribeChannel / publish / listChannels ────────────────────────────
const ch1Received = [];
const ch1Unsub1 = eventBus.subscribeChannel('ch1', (ev) => ch1Received.push(ev));
const ch1Unsub2 = eventBus.subscribeChannel('ch1', () => { throw new Error('channel boom'); });

const pe1 = eventBus.publish('ch1', 'unit_p', { metadata: { a: 1 } });
assert.strictEqual(pe1.channel, 'ch1', 'published event has channel set');
assert.strictEqual(pe1.event_type, 'unit_p', 'published event type correct');
assert.deepStrictEqual(pe1.metadata, { a: 1 }, 'published event metadata correct');
assert.strictEqual(ch1Received.length, 1, 'channel subscriber receives published event');
assert.strictEqual(ch1Received[0].event_id, pe1.event_id, 'channel subscriber gets same event');

eventBus.publish('other', 'unit_q');
assert.strictEqual(ch1Received.length, 1, 'publish to other channel does not reach ch1 subscriber');

const chInfo = eventBus.listChannels().find(c => c.name === 'ch1');
assert.deepStrictEqual(chInfo, { name: 'ch1', subscribers: 2, recentEvents: 1 }, 'listChannels shows correct counts before unsubscribe');

ch1Unsub1();
const chInfoAfter = eventBus.listChannels().find(c => c.name === 'ch1');
assert.deepStrictEqual(chInfoAfter, { name: 'ch1', subscribers: 1, recentEvents: 1 }, 'listChannels shows subscribers: 1 after first unsubscribe');

// ── Case 5: History cap per channel ──────────────────────────────────────────────
for (let i = 0; i < 210; i++) {
  eventBus.publish('big', 'unit_big', { metadata: { i } });
}
const bigHist = eventBus.getChannelHistory('big', 1000);
assert.strictEqual(bigHist.length, 200, 'history capped at 200');
assert.strictEqual(bigHist[0].metadata.i, 10, 'first entry is event 10 (events 0-9 evicted)');
const lastTwo = eventBus.getChannelHistory('big', 2).map(e => e.metadata.i);
assert.deepStrictEqual(lastTwo, [208, 209], 'last two entries are 208 and 209');
assert.deepStrictEqual(eventBus.getChannelHistory('never-used'), [], 'getChannelHistory unknown channel returns empty array');

// ── Case 6: Distinct-channel cap ─────────────────────────────────────────────────
for (let i = 0; i < 505; i++) {
  eventBus.publish(`cap-${i}`, 'unit_cap', { metadata: { i } });
}
assert.deepStrictEqual(eventBus.getChannelHistory('cap-0'), [], 'cap-0 evicted by distinct-channel cap');
assert.strictEqual(eventBus.getChannelHistory('cap-504').length, 1, 'cap-504 has one event');
const capChannels = eventBus.listChannels().filter(c => c.name.startsWith('cap-'));
assert.strictEqual(capChannels.length, 500, 'listChannels shows 500 cap-* channels (capped)');

console.log('Event bus unit tests passed.');
