'use strict';
/**
 * Console / scheduled work (routes/console.php equivalent). Laravel's only console command is the stock `inspire`
 * quote; there are no scheduled jobs and no queued jobs (events are dispatched synchronously).
 * Run: `node src/jobs/index.js inspire`
 */
const QUOTES = [
  '"An unexamined life is not worth living." - Socrates',
  '"Simplicity is the ultimate sophistication." - Leonardo da Vinci',
  '"Well begun is half done." - Aristotle',
  '"Act only according to that maxim whereby you can, at the same time, will that it should become a universal law." - Immanuel Kant',
  '"Because you are alive, everything is possible." - Thich Nhat Hanh',
  '"He who is contented is rich." - Laozi',
  '"Smile, breathe, and go slowly." - Thich Nhat Hanh',
];

const commands = {
  inspire: { purpose: 'Display an inspiring quote', run() { console.log(QUOTES[Math.floor(Math.random() * QUOTES.length)]); } },
};
/** Scheduled tasks (Schedule::command(...)): none defined in the Laravel app. */
const schedule = [];

if (require.main === module) {
  const name = process.argv[2];
  if (!commands[name]) { console.log('Available commands: ' + Object.keys(commands).join(', ')); process.exit(name ? 1 : 0); }
  commands[name].run();
}

module.exports = { commands, schedule };
