'use strict';
/**
 * Event/listener registry (Laravel event auto-discovery): wires the listener classes in src/listeners to the events in src/events
 * using the map in listeners-map.js. Idempotent: call `register()` once at boot (app.js does).
 */
const dispatcher = require('./dispatcher');

let registered = false;
function register() {
  if (registered) return dispatcher;
  registered = true;
  const map = require('./listeners-map');
  for (const eventName of Object.keys(map)) {
    for (const l of map[eventName]) dispatcher.listen(eventName, l);
  }
  return dispatcher;
}

module.exports = { register, ...dispatcher };
