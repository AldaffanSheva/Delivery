import NodeCache from 'node-cache';
import { config } from '../config.js';

/**
 * In-memory cache layer. Keys are namespaced by purpose so we can selectively
 * flush (e.g., when a device is deleted).
 *
 * Key conventions:
 *   metrics:<deviceId>            -> full metrics snapshot
 *   metrics:<deviceId>:<section>  -> per-section snapshot (utilization, processes, anydesk, network)
 *   digipos:<code>                -> parsed Digipos payload
 *   netsample:<deviceId>          -> last nethogs sample (used to compute deltas)
 */
const cache = new NodeCache({
  stdTTL: config.cache.metricsTtlSec,
  checkperiod: 30,
  useClones: false,
});

export const metricsKey = (deviceId, section) =>
  section ? `metrics:${deviceId}:${section}` : `metrics:${deviceId}`;

export const digiposKey = (code) => `digipos:${code}`;
export const netSampleKey = (deviceId) => `netsample:${deviceId}`;

export const cacheGet = (key) => cache.get(key);
export const cacheSet = (key, value, ttlSec) =>
  ttlSec != null ? cache.set(key, value, ttlSec) : cache.set(key, value);
export const cacheDel = (key) => cache.del(key);

export const flushForDevice = (deviceId) => {
  const keys = cache.keys().filter((k) => k.includes(`:${deviceId}`));
  if (keys.length) cache.del(keys);
};

export default cache;
