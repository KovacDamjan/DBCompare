#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require('node:fs');
const path = require('node:path');

function chmodRecursive(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return;
  }

  try {
    if (stat.isDirectory()) {
      fs.chmodSync(targetPath, 0o755);
      const entries = fs.readdirSync(targetPath);
      for (const entry of entries) {
        chmodRecursive(path.join(targetPath, entry));
      }
      return;
    }
    fs.chmodSync(targetPath, 0o644);
  } catch (error) {
    console.warn(`[afterPack] chmod failed for ${targetPath}: ${error?.message || error}`);
  }
}

async function patchWindowsExeIcon(context) {
  const appOutDir = String(context?.appOutDir || '').trim();
  const projectDir = String(context?.packager?.projectDir || process.cwd()).trim();
  if (!appOutDir || !projectDir) {
    return;
  }

  const productFilename = String(context?.packager?.appInfo?.productFilename || 'DBCompare').trim();
  const exePath = path.join(appOutDir, `${productFilename}.exe`);
  const iconPath = path.join(projectDir, 'build', 'icons', 'icon.ico');
  if (!fs.existsSync(exePath) || !fs.existsSync(iconPath)) {
    console.warn('[afterPack] Skipping Windows icon patch (exe or icon file missing).');
    return;
  }

  try {
    const rceditModule = await import('rcedit');
    const rcedit = rceditModule?.default || rceditModule?.rcedit || rceditModule;
    if (typeof rcedit !== 'function') {
      throw new TypeError('rcedit is not a function');
    }
    await rcedit(exePath, { icon: iconPath });
    console.log(`[afterPack] Patched Windows exe icon: ${exePath}`);
  } catch (error) {
    console.warn(`[afterPack] Failed to patch Windows exe icon: ${error?.message || error}`);
  }
}

module.exports = async function afterPack(context) {
  if (!context) {
    return;
  }

  if (context.electronPlatformName === 'win32') {
    await patchWindowsExeIcon(context);
    return;
  }

  // DBCompare does not package extra macOS resource trees that need permission fixes.
  // Leave the macOS bundle untouched so electron-builder can preserve executable bits.
};
