// SPDX-License-Identifier: AGPL-3.0-or-later
// A tiny SMTP server for the e2e stack (step 54b): plain `net`, no TLS, no dependency, nothing in either image. The api reaches it
// through the host gateway with SMTP_SECURE=none and no user, and every message it accepts is written to a file the tests read.
// It speaks just enough SMTP for nodemailer: EHLO/HELO, MAIL, RCPT, DATA, RSET, NOOP, QUIT.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { join } from 'node:path';

/** One caught message, as saved: the envelope and the raw message (headers and MIME body, dot-unstuffed). */
export interface CaughtMail {
  from: string;
  to: string[];
  raw: string;
  at: string;
}

export function startCatcher(host: string, port: number, dir: string): Promise<Server> {
  mkdirSync(dir, { recursive: true });
  let count = 0;
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let from = '';
    let to: string[] = [];
    let data: string[] | null = null;
    const say = (line: string) => socket.write(`${line}\r\n`);
    say('220 kinship-e2e catcher');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== '.') {
            data.push(line.startsWith('.') ? line.slice(1) : line);
            continue;
          }
          const mail: CaughtMail = { from, to, raw: data.join('\r\n'), at: new Date().toISOString() };
          count += 1;
          writeFileSync(join(dir, `${Date.now()}-${String(count).padStart(4, '0')}.json`), JSON.stringify(mail));
          data = null;
          from = '';
          to = [];
          say('250 2.0.0 caught');
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
        if (verb === 'EHLO') say('250-kinship-e2e\r\n250 8BITMIME');
        else if (verb === 'HELO') say('250 kinship-e2e');
        else if (verb === 'MAIL') {
          from = address;
          say('250 2.1.0 ok');
        } else if (verb === 'RCPT') {
          to = [...to, address.toLowerCase()];
          say('250 2.1.5 ok');
        } else if (verb === 'DATA') {
          data = [];
          say('354 end with <CRLF>.<CRLF>');
        } else if (verb === 'RSET') {
          from = '';
          to = [];
          say('250 2.0.0 ok');
        } else if (verb === 'NOOP') say('250 2.0.0 ok');
        else if (verb === 'QUIT') {
          say('221 2.0.0 bye');
          socket.end();
        } else say('502 5.5.2 not here');
      }
    });
    socket.on('error', () => socket.destroy());
  });
  // The test runner must be able to exit with the catcher still listening.
  server.unref();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
