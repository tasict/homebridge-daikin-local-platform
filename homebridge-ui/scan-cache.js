// The network scan's results, kept on the Homebridge host so the settings
// page can show each unit's name, MAC and firmware as soon as it opens —
// before the scan of that visit (several seconds of UDP) has answered.
// Stored as <storage>/homebridge-daikin-local-platform/scan-cache.json.
const fs = require('fs');
const path = require('path');

// Units no scan has found for this long drop out of the cache.
const MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

const byIp = (a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true });

function readScanCache(file) {
  try {
    const devices = JSON.parse(fs.readFileSync(file, 'utf8')).devices;
    return Array.isArray(devices)
      ? devices.filter((device) => device && typeof device.ip === 'string' && device.ip !== '')
      : [];
  } catch (e) {
    // No cache yet, or unreadable: start over.
    return [];
  }
}

// A scan merged into the saved results: a unit found again replaces its
// entry, also one under an address it has left (same MAC, e.g. after a DHCP
// change); a unit not found keeps its entry, since UDP replies get lost and a
// unit may simply be off, until it ages out.
function mergeScan(saved, found, now = Date.now()) {
  const foundIps = new Set(found.map((device) => device.ip));
  const foundMacs = new Set(found.map((device) => device.mac).filter((mac) => mac));
  const seen = new Date(now).toISOString();

  const kept = saved.filter((device) => {
    const age = now - Date.parse(device.seen);
    return !foundIps.has(device.ip)
      && !(device.mac && foundMacs.has(device.mac))
      && Number.isFinite(age) && age < MAX_AGE_MS;
  });

  return [...kept, ...found.map((device) => ({ ...device, seen }))].sort(byIp);
}

// Written to a temporary file first, so a reader never sees half a file.
function writeScanCache(file, devices) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ devices }, null, 2));
  fs.renameSync(temp, file);
}

module.exports = { readScanCache, mergeScan, writeScanCache, MAX_AGE_MS };
