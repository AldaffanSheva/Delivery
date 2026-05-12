#!/usr/bin/env node
/**
 * CLI to seed / update the sudo password stored (base64) in SQLite.
 *
 * Usage:
 *   node scripts/set-sudo-password.js
 *   echo "PWD" | node scripts/set-sudo-password.js --stdin
 *   node scripts/set-sudo-password.js --clear
 *
 * The password is read with terminal echo disabled (when run interactively)
 * and is never logged or printed back.
 */

import { setSudoPassword, hasSudoPassword, clearSudoPassword } from '../src/db/credentials.js';

const args = new Set(process.argv.slice(2));

async function readPasswordFromStdin() {
  return new Promise((resolve, reject) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; });
    process.stdin.on('end', () => resolve(buf.replace(/\r?\n$/, '')));
    process.stdin.on('error', reject);
  });
}

async function readPasswordInteractive(prompt) {
  return new Promise((resolve, reject) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error('not a TTY; pipe a password via --stdin instead'));
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let pwd = '';
    const onData = (key) => {
      // Ctrl-C
      if (key === '\u0003') {
        cleanup();
        process.stdout.write('\n');
        process.exit(130);
      }
      // Enter
      if (key === '\r' || key === '\n') {
        cleanup();
        process.stdout.write('\n');
        resolve(pwd);
        return;
      }
      // Backspace
      if (key === '\u007f' || key === '\b') {
        pwd = pwd.slice(0, -1);
        return;
      }
      pwd += key;
    };
    function cleanup() {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    }
    stdin.on('data', onData);
  });
}

async function main() {
  if (args.has('--clear')) {
    clearSudoPassword();
    console.log('sudo credential cleared.');
    return;
  }

  let pwd;
  if (args.has('--stdin')) {
    pwd = await readPasswordFromStdin();
  } else {
    const verb = hasSudoPassword() ? 'Update' : 'Set';
    pwd = await readPasswordInteractive(`${verb} sudo password (input hidden): `);
    if (!pwd) {
      console.error('aborted: empty password');
      process.exit(1);
    }
    const confirm = await readPasswordInteractive('Confirm: ');
    if (confirm !== pwd) {
      console.error('aborted: passwords did not match');
      process.exit(1);
    }
  }

  if (!pwd) {
    console.error('aborted: empty password');
    process.exit(1);
  }
  setSudoPassword(pwd);
  // Length only — never log the value itself.
  console.log(`sudo credential saved (${pwd.length} chars).`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
