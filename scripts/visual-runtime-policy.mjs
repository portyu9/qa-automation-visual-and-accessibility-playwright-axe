import { isDeepStrictEqual } from 'node:util';
import { resolvePlaywrightVersion } from './resolve-playwright-runtime.mjs';

const DIRECT_TOOLS = ['@playwright/test', 'playwright-core'];
const TOOL_PACKAGES = ['@playwright/test', 'playwright', 'playwright-core'];
const PACKAGE_FILES = ['package-lock.json', 'package.json'];

function versionParts(value) {
  const parts = value.split('.').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) {
    throw new Error('Playwright release is outside the safe semantic version range');
  }
  return parts;
}

function withoutToolVersions(manifest) {
  const copy = globalThis.structuredClone(manifest);
  for (const name of DIRECT_TOOLS) delete copy.devDependencies[name];
  return copy;
}

function normalizedToolRecord(record, name, version) {
  const tail = name.split('/').at(-1);
  if (
    record?.version !== version ||
    record.resolved !== `https://registry.npmjs.org/${name}/-/${tail}-${version}.tgz` ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(record.integrity ?? '') ||
    record.hasInstallScript === true ||
    record.link === true
  ) {
    throw new Error(`Unsafe or incomplete locked Playwright package: ${name}`);
  }
  const copy = globalThis.structuredClone(record);
  for (const key of ['version', 'resolved', 'integrity']) delete copy[key];
  if (name === '@playwright/test') copy.dependencies.playwright = '<tool-version>';
  if (name === 'playwright') copy.dependencies['playwright-core'] = '<tool-version>';
  return copy;
}

/**
 * A renderer migration may change only the three existing Playwright packages.
 * It never grants authority to application, assertion, threshold or fixture edits.
 * Ineligible mixed/major changes keep the original canonical comparison/review path.
 */
export function classifyVisualRuntimeTransition({
  baseManifest,
  baseLock,
  candidateManifest,
  candidateLock,
  changedFiles,
}) {
  const baseVersion = resolvePlaywrightVersion(baseManifest, baseLock);
  const candidateVersion = resolvePlaywrightVersion(candidateManifest, candidateLock);
  const canonical = (reason) => ({ mode: 'canonical', baseVersion, candidateVersion, reason });
  if (baseVersion === candidateVersion) return canonical('unchanged Playwright runtime');
  const old = versionParts(baseVersion);
  const next = versionParts(candidateVersion);
  if (
    old[0] !== next[0] ||
    !(next[1] > old[1] || (next[1] === old[1] && next[2] > old[2]))
  ) {
    return canonical('major, downgrade or non-increasing renderer transition requires review');
  }
  if (
    !Array.isArray(changedFiles) ||
    !isDeepStrictEqual([...changedFiles].sort(), PACKAGE_FILES) ||
    !isDeepStrictEqual(withoutToolVersions(baseManifest), withoutToolVersions(candidateManifest))
  ) {
    return canonical('mixed application, configuration or non-renderer dependency change');
  }
  if (baseLock.lockfileVersion !== 3 || candidateLock.lockfileVersion !== 3) {
    throw new Error('Runtime calibration requires npm lockfileVersion 3');
  }
  const oldLock = globalThis.structuredClone(baseLock);
  const newLock = globalThis.structuredClone(candidateLock);
  for (const lock of [oldLock, newLock]) {
    for (const name of DIRECT_TOOLS) delete lock.packages[''].devDependencies[name];
  }
  for (const name of TOOL_PACKAGES) {
    const key = `node_modules/${name}`;
    oldLock.packages[key] = normalizedToolRecord(oldLock.packages[key], name, baseVersion);
    newLock.packages[key] = normalizedToolRecord(newLock.packages[key], name, candidateVersion);
  }
  if (!isDeepStrictEqual(oldLock, newLock)) {
    return canonical('lock graph or package metadata changes outside the exact renderer versions');
  }
  return {
    mode: 'accepted-base-with-candidate-runtime',
    baseVersion,
    candidateVersion,
    reason: 'only exact, integrity-locked existing Playwright renderer packages changed',
  };
}
