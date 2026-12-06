import { spawn } from 'node:child_process';
import process from 'node:process';

function spawnWorkspaceDev(workspace) {
  if (process.platform === 'win32') {
    return spawn('cmd.exe', ['/d', '/s', '/c', 'npm', '--workspace', workspace, 'run', 'dev'], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  }
  return spawn('npm', ['--workspace', workspace, 'run', 'dev'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
}

const children = [
  spawnWorkspaceDev('@citeroad/api'),
  spawnWorkspaceDev('@citeroad/web'),
];

let shuttingDown = false;

function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
  process.exitCode = exitCode;
}

for (const child of children) {
  child.on('exit', (code) => {
    if (!shuttingDown && code !== null && code !== 0) {
      shutdown(code);
    }
  });
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
