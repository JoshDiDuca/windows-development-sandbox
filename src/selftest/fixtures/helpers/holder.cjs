'use strict';
// Holds a slot's named pipe like a background helper: `node holder.cjs <pipe> [hang]`. Prints "held" or "taken"; with
// `hang` it then never answers again. Ends by itself after a minute, so a broken test leaves nothing behind.
const net = require('node:net');

const [pipe, mode] = process.argv.slice(2);
const LIFE_MS = 60000;
const born = Date.now();
const server = net.createServer((socket) => socket.destroy());
server.on('error', () => {
  process.stdout.write('taken\n', () => process.exit(3));
});
server.listen(pipe, () => {
  process.stdout.write('held\n', () => {
    if (mode === 'hang') while (Date.now() - born < LIFE_MS);
    setTimeout(() => process.exit(0), LIFE_MS - (Date.now() - born));
  });
});
