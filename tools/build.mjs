// Build dist/blip-net.js: the modem (src/beep.js), public relay/ICE (src/relay.js), and the link (src/net.js), one dependency-free classic script.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const read = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');
mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('../dist/blip-net.js', import.meta.url), read('beep.js') + '\n' + read('relay.js') + '\n' + read('net.js'));
