const { spawnSync } = require('node:child_process');

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...opts
  });
  return result.status === null ? 1 : result.status;
}

function withBuilderEnv(base = {}) {
  const env = {
    ...process.env,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    WIN_CSC_LINK: '',
    WIN_CSC_KEY_PASSWORD: '',
    ...base
  };

  return env;
}

function runBuilder(args) {
  return run('npx', ['electron-builder', ...args], { env: withBuilderEnv() });
}

async function main() {
  const ngStatus = run('npx', ['ng', 'build', '--base-href', './']);
  if (ngStatus !== 0) {
    process.exit(ngStatus);
  }

  const status = runBuilder([]);
  process.exit(status);
}

main().catch((error) => {
  console.error(`[desktop:build] Failed: ${error?.message || error}`);
  process.exit(1);
});
