import { spawnSync } from 'node:child_process';

// Once shared is built, report every independent failure in one run.
const checks = [
  ['pnpm', '-r', 'run', 'lint'],
  ['go', '-C', 'apps/agent', 'vet', './...'],
  ['sh', '-n', 'apps/agent/nekoagent'],
  ['sh', '-n', 'apps/agent/install.sh'],
  ['pnpm', 'typecheck'],
  ['go', '-C', 'apps/agent', 'build', './...'],
  ['pnpm', 'test'],
  ['pnpm', 'check:api-routes'],
];

const failures = [];
for (const [command, ...args] of checks) {
  const label = [command, ...args].join(' ');
  console.info(`[check] ${label}`);
  const { error, status } = spawnSync(command, args, { stdio: 'inherit' });
  if (error) console.error(error.message);
  if (status !== 0) failures.push(label);
}

if (failures.length) {
  console.error(`[check] Failed: ${failures.join(', ')}`);
  process.exitCode = 1;
}
