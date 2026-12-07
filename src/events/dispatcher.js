'use strict';
/**
 * Minimal Laravel-style event dispatcher. Listeners run sequentially, in registration order, and `dispatch()` resolves
 * after all of them finished (Laravel's sync dispatch semantics) - ALWAYS `await` it. A listener may be a function
 * (event) => any, or an object/class exposing `handle(event)`. An error in a listener propagates to the dispatcher caller.
 */
const listeners = new Map(); // eventName -> [fn]

function toFn(l) {
  if (l && typeof l.handle === 'function') return (e) => l.handle(e);                              // object / class with static handle()
  if (typeof l === 'function' && l.prototype && typeof l.prototype.handle === 'function') return (e) => new l().handle(e);
  if (typeof l === 'function') return l;
  throw new Error('Invalid event listener');
}

function listen(eventName, listener) {
  const key = typeof eventName === 'function' ? (eventName.eventName || eventName.name) : eventName;
  if (!listeners.has(key)) listeners.set(key, []);
  listeners.get(key).push({ raw: listener, fn: toFn(listener) });
}

async function dispatch(eventName, payload) {
  const key = typeof eventName === 'function' ? (eventName.eventName || eventName.name) : eventName;
  const list = (listeners.get(key) || []).slice();
  for (const l of list) await l.fn(payload);
  return payload;
}

function hasListeners(eventName) { return (listeners.get(eventName) || []).length > 0; }
function getListeners(eventName) { return (listeners.get(eventName) || []).map((l) => l.raw); }
function forget(eventName) { listeners.delete(eventName); }
function flush() { listeners.clear(); }

module.exports = { listen, dispatch, hasListeners, getListeners, forget, flush };
