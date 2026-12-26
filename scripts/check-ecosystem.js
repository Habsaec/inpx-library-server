#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readerDir = path.resolve(rootDir, '..', 'inpx-book-reader');
const readerPkg = path.join(readerDir, 'package.json');

function runNpmScript(scriptName, cwd) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && /npm-cli\.js$/i.test(npmExecPath) && fs.existsSync(npmExecPath)) {
    return spawnSync(process.execPath, [npmExecPath, 'run', scriptName], {
      cwd,
      stdio: 'inherit',
      windowsHide: true
    });
  }
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/s', '/c', `npm run ${scriptName}`], {
      cwd,
      stdio: 'inherit',
      windowsHide: true
    });
  }
  return spawnSync('npm', ['run', scriptName], {
    cwd,
    stdio: 'inherit'
  });
}

function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

const steps = [
  { label: 'server lint', script: 'lint', cwd: rootDir, required: true },
  { label: 'server tests', script: 'test', cwd: rootDir, required: true },
  { label: 'reader verify:guards', script: 'verify:guards', cwd: readerDir, required: false }
];

const summary = [];
const totalStart = Date.now();

for (const step of steps) {
  if (!step.required && !fs.existsSync(readerPkg)) {
    console.log(`\n[check:ecosystem] SKIP ${step.label} (sibling ${readerDir} not found)`);
    summary.push(`SKIP  ${step.label} (sibling repo absent)`);
    continue;
  }

  console.log(`\n[check:ecosystem] ==> ${step.label} (npm run ${step.script} in ${path.basename(step.cwd)})`);
  const started = Date.now();
  const result = runNpmScript(step.script, step.cwd);
  const elapsed = formatDuration(Date.now() - started);

  if (result.error) {
    console.error(`\n[check:ecosystem] FAIL ${step.label} (${elapsed}): ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    const code = result.status ?? 1;
    console.error(`\n[check:ecosystem] FAIL ${step.label} (${elapsed}, exit ${code})`);
    process.exit(code);
  }

  summary.push(`PASS  ${step.label} (${elapsed})`);
}

console.log(`\n[check:ecosystem] All checks passed in ${formatDuration(Date.now() - totalStart)}:`);
for (const line of summary) {
  console.log(`  - ${line}`);
}
