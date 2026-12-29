// Per-device doc devices/<deviceId>.json.enc (CONTRACT: Device) and the shared Collect gap.
import { nowIso, readDir, readEnc, writeEnc } from './store.js';

export const DEVICE_WRITE_MS = 30 * 60 * 1000;
export const SHARED_GAP_MS = 6 * 60 * 60 * 1000;

/** @param {string} deviceId */
export const devicePath = (deviceId) => `devices/${deviceId}.json.enc`;

/** "Windows · a1b2" style default name. @param {string} deviceId */
export function defaultDeviceName(deviceId) {
  const nav = globalThis.navigator || {};
  const p = nav.userAgentData?.platform || (nav.platform || '').replace(/^Win32$/, 'Windows') || 'Computer';
  return `${p} · ${String(deviceId).slice(0, 4)}`;
}

/**
 * Was `platform` collected by any device within gapMs? (pure)
 * @param {any[]} devices @param {'x'|'reddit'} platform @param {number} now @param {number} [gapMs]
 */
export function recentlyCollected(devices, platform, now, gapMs = SHARED_GAP_MS) {
  return (devices || []).some((d) => {
    const t = Date.parse(d?.lastCollectAt?.[platform] || '');
    return Number.isFinite(t) && now - t < gapMs && t <= now + 60_000;
  });
}

/** Merge a device doc (pure). */
export function mergeDevice(existing, deviceId, patch, now) {
  const e = existing && typeof existing === 'object' ? existing : {};
  return {
    v: 1,
    deviceId,
    name: String(patch?.name || e.name || defaultDeviceName(deviceId)).slice(0, 60),
    firstSeen: e.firstSeen || now,
    lastSeen: now,
    lastCollectAt: { x: null, reddit: null, ...(e.lastCollectAt || {}), ...(patch?.lastCollectAt || {}) },
  };
}

/**
 * Write this device's doc. Without a patch it's throttled to once per 30 min.
 * @param {import('./store.js').Session} s @param {{name?:string, lastCollectAt?:Record<string,string>}} [patch]
 */
export async function touchDevice(s, patch = null) {
  const { lastDeviceWrite, deviceRegistered } = await chrome.storage.local.get(['lastDeviceWrite', 'deviceRegistered']);
  if (!patch && lastDeviceWrite && Date.now() - Date.parse(lastDeviceWrite) < DEVICE_WRITE_MS) return null;
  const path = devicePath(s.deviceId);
  const existing = await readEnc(s, path); // network errors propagate (never mistaken for "removed")
  if (!existing && deviceRegistered && !patch) {
    // Removed from another computer: forget the key so the passphrase is needed again.
    await chrome.storage.local.remove(['deviceRegistered', 'lastDeviceWrite']);
    return { removed: true };
  }
  const doc = mergeDevice(existing, s.deviceId, patch, nowIso());
  await writeEnc(s, path, doc);
  await chrome.storage.local.set({ lastDeviceWrite: doc.lastSeen, deviceRegistered: true });
  return doc;
}

/** @param {import('./store.js').Session} s */
export async function listDevices(s) {
  return readDir(s, 'devices');
}

/** Remove another device's docs (its GitHub sign-in can't be revoked from here). */
export async function removeDevice(s, deviceId) {
  await s.gh.delete(devicePath(deviceId), 'digest: remove device');
  await s.gh.delete(`reads/${deviceId}.json.enc`, 'digest: remove device reads');
}
