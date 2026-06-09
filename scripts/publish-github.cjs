const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

function loadDotEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function getEnv() {
  const fromFile = loadDotEnvFile(path.resolve(process.cwd(), '.env'));
  return { ...fromFile, ...process.env };
}

function githubRequest(pathname, token, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        protocol: 'https:',
        hostname: 'api.github.com',
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': 'DBCompare-publish-check',
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
              }
            : {})
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(raw);
          } catch {
            json = { raw };
          }
          resolve({ status: Number(res.statusCode || 0), json, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function run(cmd, args, env) {
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32'
  });
  return result.status ?? 1;
}

function canCreateSymlinkOnWindows() {
  if (process.platform !== 'win32') {
    return true;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbcompare-publish-symlink-check-'));
  const target = path.join(dir, 'target.txt');
  const link = path.join(dir, 'link.txt');
  try {
    fs.writeFileSync(target, 'ok', 'utf8');
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

function runPublishBuilder(env) {
  if (process.platform !== 'win32') {
    return run('npx', ['electron-builder', '--publish', 'always'], env);
  }

  if (!canCreateSymlinkOnWindows()) {
    console.log('[publish] Windows symlink privilege is not available. Using quick publish directly.');
    return run('npx', ['electron-builder', '--publish', 'always'], env);
  }

  console.log('[publish] Windows publish: trying full-icon build (signAndEditExecutable=true)...');
  let code = run(
    'npx',
    ['electron-builder', '--publish', 'always', '--config.win.signAndEditExecutable=true'],
    env
  );
  if (code === 0) {
    return 0;
  }

  console.warn('[publish] Full-icon publish failed. Falling back to quick publish.');
  code = run('npx', ['electron-builder', '--publish', 'always'], env);
  return code;
}

function runCapture(cmd, args, env) {
  const result = spawnSync(cmd, args, {
    stdio: 'pipe',
    env,
    shell: false,
    encoding: 'utf8'
  });
  return {
    code: result.status ?? 1,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim()
  };
}

function withHttpCredentials(remoteUrl, username, password) {
  const url = String(remoteUrl || '').trim();
  const user = String(username || '').trim();
  const pass = String(password || '').trim();
  if (!url || !user || !pass) return url;
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    parsed.username = user;
    parsed.password = pass;
    return parsed.toString();
  } catch {
    return url;
  }
}

function buildAuthenticatedRemote(remoteName, username, password) {
  const remoteUrlResp = runCapture('git', ['remote', 'get-url', remoteName]);
  const remoteUrl =
    remoteUrlResp.code === 0 && remoteUrlResp.stdout ? String(remoteUrlResp.stdout).trim() : remoteName;
  return withHttpCredentials(remoteUrl, username, password) || remoteName;
}

function buildGitHubRepoRemote(owner, repo, token) {
  const safeToken = String(token || '').trim();
  if (!safeToken) {
    throw new Error('Missing GitHub token.');
  }
  return `https://x-access-token:${safeToken}@github.com/${owner}/${repo}.git`;
}

function fetchTagsFromRemote(remoteName, username, password) {
  const authenticatedRemote = buildAuthenticatedRemote(remoteName, username, password);
  const fetchResp = runCapture('git', ['fetch', authenticatedRemote, '--tags']);
  if (fetchResp.code !== 0) {
    throw new Error(
      `Failed to fetch tags from ${remoteName}. ${fetchResp.stderr || fetchResp.stdout || ''}`.trim()
    );
  }
}

function fetchAllTags(privateRemote, privateGitUsername, privateGitPassword) {
  fetchTagsFromRemote(privateRemote, privateGitUsername, privateGitPassword);
}

function listRawTags() {
  const resp = runCapture('git', ['tag', '--list', '*']);
  if (resp.code !== 0 || !resp.stdout) return [];
  return resp.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseSemverTag(tag) {
  const value = String(tag || '').trim();
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return null;
  return {
    tag: `v${match[1]}.${match[2]}.${match[3]}`,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3])
  };
}

function compareSemverTagAsc(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function localTagExists(tagName) {
  const localTagResp = runCapture('git', ['tag', '--list', tagName]);
  return localTagResp.code === 0 && localTagResp.stdout.split(/\r?\n/).includes(tagName);
}

function normalizeLocalSemverTags() {
  const rawTags = listRawTags();
  for (const raw of rawTags) {
    const bareMatch = /^(\d+\.\d+\.\d+)$/.exec(raw);
    if (!bareMatch) continue;
    const prefixed = `v${bareMatch[1]}`;
    if (localTagExists(prefixed)) continue;
    const targetResp = runCapture('git', ['rev-list', '-n', '1', raw]);
    const targetCommit = String(targetResp.stdout || '').trim();
    if (targetResp.code !== 0 || !targetCommit) continue;
    const createResp = runCapture('git', ['tag', prefixed, targetCommit]);
    if (createResp.code === 0) {
      console.log(`[publish] Normalized local tag ${raw} -> ${prefixed}`);
    }
  }
}

function ensureCleanPrivateGit(privateRemote, privateGitUsername, privateGitPassword) {
  const statusResp = runCapture('git', ['status', '--porcelain']);
  if (statusResp.code !== 0) throw new Error('Unable to read git status.');
  if (statusResp.stdout) {
    throw new Error('Private git is not clean. Commit/stash/discard local changes before publish.');
  }

  const branchResp = runCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branchName = String(branchResp.stdout || '').trim();
  if (branchResp.code !== 0 || !branchName || branchName === 'HEAD') {
    throw new Error('Publish must run on a named git branch (detached HEAD is not allowed).');
  }

  const remoteResp = runCapture('git', ['remote']);
  const remotes =
    remoteResp.code === 0
      ? remoteResp.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  if (!remotes.includes(privateRemote)) {
    throw new Error(`Missing private git remote "${privateRemote}".`);
  }

  const authenticatedRemote = buildAuthenticatedRemote(
    privateRemote,
    privateGitUsername,
    privateGitPassword
  );

  const upstreamResp = runCapture('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = String(upstreamResp.stdout || '').trim();
  const remoteBranchName =
    upstreamResp.code === 0 && upstream.startsWith(`${privateRemote}/`)
      ? upstream.slice(privateRemote.length + 1)
      : branchName;

  const remoteBranchRef = `refs/remotes/${privateRemote}/${remoteBranchName}`;
  const fetchResp = runCapture('git', ['fetch', authenticatedRemote || privateRemote, remoteBranchName]);
  if (fetchResp.code !== 0) {
    throw new Error(
      `Failed to fetch ${privateRemote}/${remoteBranchName}. ${fetchResp.stderr || fetchResp.stdout || ''}`.trim()
    );
  }

  const remoteBranchResp = runCapture('git', ['show-ref', '--verify', '--quiet', remoteBranchRef]);
  if (remoteBranchResp.code !== 0) {
    throw new Error(
      `Private git branch "${privateRemote}/${remoteBranchName}" was not found locally. Fetch/push that branch first.`
    );
  }

  const divergenceResp = runCapture('git', [
    'rev-list',
    '--left-right',
    '--count',
    `${branchName}...${privateRemote}/${remoteBranchName}`
  ]);
  if (divergenceResp.code !== 0 || !divergenceResp.stdout) {
    throw new Error('Unable to verify divergence against private git.');
  }
  const [aheadRaw, behindRaw] = divergenceResp.stdout.split(/\s+/);
  const ahead = Number(aheadRaw || '0');
  const behind = Number(behindRaw || '0');
  if (ahead > 0 || behind > 0) {
    throw new Error(
      `Private git is not synced (${privateRemote}/${remoteBranchName}). ahead=${ahead}, behind=${behind}.`
    );
  }

  return {
    branchName,
    remoteBranchName,
    fetchTarget: authenticatedRemote || privateRemote
  };
}

function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    return String(pkg.version || '').trim();
  } catch {
    return '';
  }
}

function setPackageVersion(nextVersion) {
  const filePath = path.resolve(process.cwd(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  pkg.version = nextVersion;
  fs.writeFileSync(filePath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

function bumpPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || '').trim());
  if (!match) {
    throw new Error(`Version "${version}" is not semver patch format (x.y.z).`);
  }
  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3]) + 1}`;
}

async function getGithubReleaseByTag(owner, repo, token, tagName) {
  const response = await githubRequest(`/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tagName)}`, token);
  if (response.status === 404) return null;
  if (response.status !== 200) {
    throw new Error(`Failed to query release ${tagName}. GitHub API status=${response.status}.`);
  }
  return response.json;
}

function releaseHasAssetsForCurrentPlatform(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const names = assets.map((asset) => String(asset?.name || '').toLowerCase());
  if (process.platform === 'win32') {
    return names.some((name) => name.endsWith('.exe') || name.includes('setup'));
  }
  if (process.platform === 'darwin') {
    return names.some((name) => name.endsWith('.dmg') || (name.endsWith('.zip') && name.includes('mac')));
  }
  return names.some((name) => name.endsWith('.appimage') || name.endsWith('.deb') || name.endsWith('.rpm'));
}

async function resolvePublishVersionAndTag(initialVersion, owner, repo, token, forceCurrentTag) {
  let version = String(initialVersion || '').trim();
  if (!version) throw new Error('Missing package.json version.');
  if (forceCurrentTag) return { version, tagName: `v${version}`, bumped: false };

  let bumped = false;
  while (true) {
    const tagName = `v${version}`;
    if (!localTagExists(tagName)) {
      if (bumped) {
        setPackageVersion(version);
        console.log(`[publish] Tag exists for current platform. Auto-bumped package version to ${version}.`);
      }
      return { version, tagName, bumped };
    }

    const release = await getGithubReleaseByTag(owner, repo, token, tagName);
    const hasPlatformAssets = release ? releaseHasAssetsForCurrentPlatform(release) : false;
    if (!hasPlatformAssets) {
      console.log(`[publish] Reusing existing tag ${tagName}; current platform assets are not published yet.`);
      return { version, tagName, bumped: false };
    }

    version = bumpPatchVersion(version);
    bumped = true;
  }
}

function createVersionCommit(version, summaryLines) {
  const addResp = runCapture('git', ['add', 'package.json']);
  if (addResp.code !== 0) {
    throw new Error(`Failed to stage package.json. ${addResp.stderr || ''}`.trim());
  }

  const lines = Array.isArray(summaryLines) ? summaryLines.filter(Boolean).slice(0, 12) : [];
  const commitArgs = ['commit', '-m', `New version ${version}`];
  if (lines.length) {
    commitArgs.push('-m', 'Summary of changes:');
    for (const line of lines) commitArgs.push('-m', `- ${line}`);
  } else {
    commitArgs.push('-m', 'Summary of changes:', '-m', '- Maintenance release.');
  }

  const commitResp = runCapture('git', commitArgs);
  if (commitResp.code !== 0) {
    throw new Error(`Failed to create version commit. ${commitResp.stderr || ''}`.trim());
  }
}

function pushPrivateBranch(fetchTarget, remoteBranchName) {
  const pushResp = runCapture('git', ['push', fetchTarget, `HEAD:${remoteBranchName}`]);
  if (pushResp.code !== 0) {
    throw new Error(
      `Failed to push version commit to private git (${remoteBranchName}). ${pushResp.stderr || pushResp.stdout || ''}`.trim()
    );
  }
}

function createLocalReleaseTag(tagName) {
  if (localTagExists(tagName)) return false;
  const createResp = runCapture('git', ['tag', '-a', tagName, '-m', `release: ${tagName}`]);
  if (createResp.code !== 0) {
    throw new Error(`Failed to create local tag ${tagName}. ${createResp.stderr || ''}`.trim());
  }
  return true;
}

function pushPrivateTag(tagName, privateRemote, privateGitUsername, privateGitPassword) {
  const authenticatedRemote = buildAuthenticatedRemote(privateRemote, privateGitUsername, privateGitPassword);
  const pushResp = runCapture('git', ['push', authenticatedRemote, tagName]);
  if (pushResp.code !== 0) {
    throw new Error(
      `Failed to push tag ${tagName} to ${privateRemote}. ${pushResp.stderr || pushResp.stdout || ''}`.trim()
    );
  }
}

function fetchTagFromPrivateRemote(tagName, privateRemote, privateGitUsername, privateGitPassword) {
  const authenticatedRemote = buildAuthenticatedRemote(
    privateRemote,
    privateGitUsername,
    privateGitPassword
  );
  const fetchResp = runCapture('git', [
    'fetch',
    authenticatedRemote,
    `refs/tags/${tagName}:refs/tags/${tagName}`
  ]);
  return fetchResp.code === 0;
}

function privateRemoteHasTag(tagName, privateRemote, privateGitUsername, privateGitPassword) {
  const authenticatedRemote = buildAuthenticatedRemote(
    privateRemote,
    privateGitUsername,
    privateGitPassword
  );
  const lsResp = runCapture('git', ['ls-remote', '--tags', authenticatedRemote, `refs/tags/${tagName}`]);
  if (lsResp.code !== 0) {
    return false;
  }
  return lsResp.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .some((line) => line.endsWith(`refs/tags/${tagName}`));
}

function ensureCurrentTagOnPrivateRemote(tagName, privateRemote, privateGitUsername, privateGitPassword) {
  let localCreated = false;
  let localFetched = false;
  let remotePushed = false;

  if (!localTagExists(tagName)) {
    const fetched = fetchTagFromPrivateRemote(
      tagName,
      privateRemote,
      privateGitUsername,
      privateGitPassword
    );
    localFetched = fetched && localTagExists(tagName);
  }

  if (!localTagExists(tagName)) {
    createLocalReleaseTag(tagName);
    localCreated = true;
  }

  if (!privateRemoteHasTag(tagName, privateRemote, privateGitUsername, privateGitPassword)) {
    pushPrivateTag(tagName, privateRemote, privateGitUsername, privateGitPassword);
    remotePushed = true;
  }

  return { localCreated, localFetched, remotePushed };
}

function bootstrapGitHubRepositoryIfEmpty(owner, repo, token, defaultBranch) {
  const repoRemote = buildGitHubRepoRemote(owner, repo, token);
  const branchName = String(defaultBranch || 'main').trim() || 'main';
  const lsRemoteResp = runCapture('git', ['ls-remote', '--heads', repoRemote, `refs/heads/${branchName}`]);
  const hasBranch =
    lsRemoteResp.code === 0 &&
    lsRemoteResp.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .some((line) => line.endsWith(`refs/heads/${branchName}`));

  if (hasBranch) {
    return false;
  }

  console.log(`[publish] GitHub repository has no ${branchName} branch yet. Bootstrapping from local HEAD...`);
  const pushResp = runCapture('git', ['push', repoRemote, `HEAD:refs/heads/${branchName}`]);
  if (pushResp.code !== 0) {
    throw new Error(
      `Failed to bootstrap GitHub repository branch ${branchName}. ${pushResp.stderr || pushResp.stdout || ''}`.trim()
    );
  }
  return true;
}

function getGitCommitSubjects(targetVersion) {
  const normalizedVersion = String(targetVersion || getPackageVersion()).trim();
  const currentTag = `v${normalizedVersion}`;
  const hasCurrentTag = localTagExists(currentTag);

  const rawTags = listRawTags();
  const semverTags = rawTags
    .map((line) => parseSemverTag(line))
    .filter((entry) => Boolean(entry))
    .sort(compareSemverTagAsc);

  const currentIndex = semverTags.findIndex((entry) => entry.tag === currentTag);
  const previousTag = currentIndex > 0 ? semverTags[currentIndex - 1].tag : '';

  let rangeArgs;
  let rangeLabel = '';
  if (hasCurrentTag) {
    // Rule requested by user:
    // - if previous tag exists, use previous..current
    // - if not, use HEAD
    rangeArgs = previousTag
      ? ['log', '--no-merges', `${previousTag}..${currentTag}`, '--pretty=format:%s']
      : ['log', '--no-merges', 'HEAD', '--pretty=format:%s'];
    rangeLabel = previousTag ? `${previousTag}..${currentTag}` : 'HEAD';
  } else {
    // Rule requested by user:
    // - if no current tag, use nearest older tag..HEAD
    // - if none, use HEAD
    const targetSemver = parseSemverTag(currentTag);
    const nearestOlderTag =
      targetSemver && semverTags.length
        ? semverTags.filter((entry) => compareSemverTagAsc(entry, targetSemver) < 0).slice(-1)[0]
        : null;
    rangeArgs = nearestOlderTag?.tag
      ? ['log', '--no-merges', `${nearestOlderTag.tag}..HEAD`, '--pretty=format:%s']
      : ['log', '--no-merges', 'HEAD', '--pretty=format:%s'];
    rangeLabel = nearestOlderTag?.tag ? `${nearestOlderTag.tag}..HEAD` : 'HEAD';
  }

  console.log(
    `[publish] Release log source: currentTag=${currentTag} exists=${hasCurrentTag} tagsSeen=${rawTags.length} previousTag=${previousTag || '(none)'} range=${rangeLabel}`
  );

  const logResp = runCapture('git', rangeArgs);
  if (logResp.code !== 0 || !logResp.stdout) return [];

  const seen = new Set();
  const subjects = [];
  for (const line of logResp.stdout.split(/\r?\n/)) {
    const subject = line.trim();
    if (!subject || seen.has(subject)) continue;
    seen.add(subject);
    subjects.push(subject);
  }
  return subjects;
}

function buildReleaseNotes(version, commits) {
  const lines = [`## Changes in v${version}`, ''];
  if (!commits.length) {
    lines.push('- Maintenance release.');
  } else {
    for (const subject of commits) lines.push(`- ${subject}`);
  }
  return `${lines.join('\n')}\n`;
}

function assertPackageVersionConsistency(expectedVersion, phase) {
  const current = getPackageVersion();
  if (current !== expectedVersion) {
    throw new Error(
      `Version mismatch (${phase}): package.json=${current}, expected=${expectedVersion}. Aborting publish to avoid wrong tag/version mapping.`
    );
  }
}

async function upsertGithubRelease(owner, repo, token, version, notes, targetBranch) {
  const tagName = `v${version}`;
  const tagPath = `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tagName)}`;
  const current = await githubRequest(tagPath, token);

  if (current.status === 200 && current.json?.id) {
    const updateResp = await githubRequest(
      `/repos/${owner}/${repo}/releases/${current.json.id}`,
      token,
      'PATCH',
      {
        tag_name: tagName,
        name: tagName,
        body: notes,
        draft: false,
        prerelease: false
      }
    );
    return {
      ok: [200, 201].includes(updateResp.status),
      status: updateResp.status,
      details: updateResp.json
    };
  }

  if (current.status === 404) {
    const createResp = await githubRequest(`/repos/${owner}/${repo}/releases`, token, 'POST', {
      tag_name: tagName,
      target_commitish: targetBranch,
      name: tagName,
      body: notes,
      draft: false,
      prerelease: false
    });

    if ([200, 201].includes(createResp.status)) {
      return { ok: true, status: createResp.status, details: createResp.json };
    }

    if (createResp.status === 422) {
      const listResp = await githubRequest(`/repos/${owner}/${repo}/releases?per_page=100`, token);
      if (listResp.status === 200 && Array.isArray(listResp.json)) {
        const existing = listResp.json.find((release) => String(release?.tag_name || '') === tagName);
        if (existing?.id) {
          const patchResp = await githubRequest(
            `/repos/${owner}/${repo}/releases/${existing.id}`,
            token,
            'PATCH',
            {
              tag_name: tagName,
              name: tagName,
              body: notes,
              draft: false,
              prerelease: false
            }
          );
          return {
            ok: [200, 201].includes(patchResp.status),
            status: patchResp.status,
            details: patchResp.json
          };
        }
      }
    }

    return { ok: false, status: createResp.status, details: createResp.json };
  }

  return { ok: false, status: current.status, details: current.json };
}

async function main() {
  const env = getEnv();
  const GH_OWNER = String(env.GH_OWNER || '').trim();
  const GH_REPO = String(env.GH_REPO || '').trim();
  const GH_TOKEN = String(env.GH_TOKEN || '').trim();
  const PRIVATE_GIT_REMOTE = String(env.PRIVATE_GIT_REMOTE || 'origin').trim();
  const PRIVATE_GIT_USERNAME = String(env.PRIVATE_GIT_USERNAME || '').trim();
  const PRIVATE_GIT_PASSWORD = String(env.PRIVATE_GIT_PASSWORD || '').trim();
  const forceCurrentTag =
    String(env.PUBLISH_CURRENT_TAG || '').trim().toLowerCase() === '1' ||
    String(env.PUBLISH_CURRENT_TAG || '').trim().toLowerCase() === 'true';

  let appVersion = getPackageVersion();
  let tagName = '';

  if (!GH_OWNER || !GH_REPO || !GH_TOKEN || !appVersion) {
    console.error('[publish] Missing required config. Ensure GH_OWNER, GH_REPO, GH_TOKEN and package.json version are set.');
    process.exit(1);
  }

  let privateGitState = null;
  if (!forceCurrentTag) {
    console.log(`[publish] Preflight: verifying private git state (${PRIVATE_GIT_REMOTE})...`);
    try {
      privateGitState = ensureCleanPrivateGit(
        PRIVATE_GIT_REMOTE,
        PRIVATE_GIT_USERNAME,
        PRIVATE_GIT_PASSWORD
      );
    } catch (error) {
      console.error(`[publish] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  } else {
    console.log('[publish] Skipping private git clean-state check (current-tag mode).');
  }

  try {
    fetchAllTags(PRIVATE_GIT_REMOTE, PRIVATE_GIT_USERNAME, PRIVATE_GIT_PASSWORD);
    normalizeLocalSemverTags();
  } catch (error) {
    console.error(`[publish] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  console.log('[publish] Preflight: validating GitHub token...');
  const userResp = await githubRequest('/user', GH_TOKEN);
  if (userResp.status !== 200) {
    console.error(`[publish] GH_TOKEN is invalid or unauthorized. /user returned ${userResp.status}.`);
    process.exit(1);
  }

  console.log(`[publish] Token OK for user: ${String(userResp.json?.login || 'unknown')}`);
  console.log(`[publish] Preflight: checking repo access ${GH_OWNER}/${GH_REPO} ...`);
  const repoResp = await githubRequest(`/repos/${GH_OWNER}/${GH_REPO}`, GH_TOKEN);
  if (repoResp.status !== 200) {
    console.error(`[publish] Cannot access repo ${GH_OWNER}/${GH_REPO}. API returned ${repoResp.status}.`);
    console.error('[publish] Check GH_OWNER/GH_REPO values, token repo permissions, and org SSO authorization.');
    process.exit(1);
  }

  const canPush = Boolean(repoResp.json?.permissions?.push);
  const canAdmin = Boolean(repoResp.json?.permissions?.admin);
  if (!canPush && !canAdmin) {
    console.error(
      `[publish] Token can read repo ${GH_OWNER}/${GH_REPO}, but has no write permission (push/admin=false).`
    );
    process.exit(1);
  }

  if (forceCurrentTag) {
    console.log('[publish] PUBLISH_CURRENT_TAG enabled: using current package.json version tag.');
  }

  const resolved = await resolvePublishVersionAndTag(
    appVersion,
    GH_OWNER,
    GH_REPO,
    GH_TOKEN,
    forceCurrentTag
  );
  appVersion = resolved.version;
  tagName = resolved.tagName;

  if (forceCurrentTag) {
    try {
      const ensured = ensureCurrentTagOnPrivateRemote(
        tagName,
        PRIVATE_GIT_REMOTE,
        PRIVATE_GIT_USERNAME,
        PRIVATE_GIT_PASSWORD
      );
      console.log(
        `[publish] Current-tag sync: localFetched=${ensured.localFetched} localCreated=${ensured.localCreated} remotePushed=${ensured.remotePushed}`
      );
    } catch (error) {
      console.error(
        `[publish] Failed to ensure current tag ${tagName} on ${PRIVATE_GIT_REMOTE}. ${error instanceof Error ? error.message : String(error)}`
      );
      process.exit(1);
    }
  }

  assertPackageVersionConsistency(appVersion, 'after resolve');
  let commitSubjects = getGitCommitSubjects(appVersion);

  if (resolved.bumped) {
    console.log(`[publish] Creating version commit for ${appVersion}...`);
    try {
      createVersionCommit(appVersion, commitSubjects);
      if (!privateGitState) {
        throw new Error('Internal error: private git state missing for version bump flow.');
      }
      pushPrivateBranch(privateGitState.fetchTarget, privateGitState.remoteBranchName);
      console.log(`[publish] Version commit pushed to ${PRIVATE_GIT_REMOTE}/${privateGitState.remoteBranchName}.`);
      commitSubjects = getGitCommitSubjects(appVersion);
    } catch (error) {
      console.error(`[publish] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }

  assertPackageVersionConsistency(appVersion, 'before release notes');
  console.log(`[publish] Preparing release notes for v${appVersion}...`);

  let releaseNotes = buildReleaseNotes(appVersion, commitSubjects);
  if (forceCurrentTag) {
    const existingRelease = await getGithubReleaseByTag(GH_OWNER, GH_REPO, GH_TOKEN, tagName);
    if (existingRelease?.body) {
      const localTagsCount = listRawTags().length;
      console.log(
        `[publish] Current-tag mode: reusing existing GitHub release notes for ${tagName} (tagsSeen=${localTagsCount}).`
      );
      releaseNotes = String(existingRelease.body);
    }
  }
  const targetBranch = String(repoResp.json?.default_branch || '').trim() || 'main';

  try {
    const repoEmpty = Boolean(repoResp.json?.empty) || Number(repoResp.json?.size ?? 0) === 0 || !targetBranch;
    if (repoEmpty || !repoResp.json?.default_branch) {
      bootstrapGitHubRepositoryIfEmpty(GH_OWNER, GH_REPO, GH_TOKEN, targetBranch || 'main');
    }
  } catch (error) {
    console.error(`[publish] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const releaseResult = await upsertGithubRelease(
    GH_OWNER,
    GH_REPO,
    GH_TOKEN,
    appVersion,
    releaseNotes,
    targetBranch
  );

  if (!releaseResult?.ok) {
    console.error(`[publish] Failed to create/update GitHub release notes. status=${releaseResult?.status ?? 'unknown'}`);
    console.error(`[publish] Release API response: ${JSON.stringify(releaseResult?.details)}`);
    process.exit(1);
  }
  console.log('[publish] Release notes prepared.');

  const childEnv = {
    ...process.env,
    GH_OWNER,
    GH_REPO,
    GH_TOKEN,
    GITHUB_TOKEN: GH_TOKEN,
    GITHUB_RELEASE_TOKEN: GH_TOKEN
  };

  if (process.platform === 'win32') {
    childEnv.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    childEnv.WIN_CSC_LINK = '';
    childEnv.WIN_CSC_KEY_PASSWORD = '';
  } else {
    delete childEnv.CSC_IDENTITY_AUTO_DISCOVERY;
    delete childEnv.WIN_CSC_LINK;
    delete childEnv.WIN_CSC_KEY_PASSWORD;
  }

  console.log('[publish] Preflight OK. Running Angular build...');
  let code = run('npx', ['ng', 'build', '--base-href', './'], childEnv);
  if (code !== 0) process.exit(code);

  assertPackageVersionConsistency(appVersion, 'before tag creation');
  if (!forceCurrentTag) {
    console.log(`[publish] Creating git tag ${tagName}...`);
    try {
      const created = createLocalReleaseTag(tagName);
      if (created) {
        pushPrivateTag(tagName, PRIVATE_GIT_REMOTE, PRIVATE_GIT_USERNAME, PRIVATE_GIT_PASSWORD);
        console.log(`[publish] Tag ${tagName} pushed to ${PRIVATE_GIT_REMOTE}.`);
      }
    } catch (error) {
      console.error(`[publish] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  } else {
    console.log('[publish] Current-tag mode: skipping local/private tag creation.');
  }

  console.log('[publish] Publishing with electron-builder...');
  code = runPublishBuilder(childEnv);
  process.exit(code);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[publish] Failed: ${message}`);
  process.exit(1);
});
