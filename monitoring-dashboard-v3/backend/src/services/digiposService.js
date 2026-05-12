import { request } from 'undici';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { cacheGet, cacheSet, digiposKey } from '../utils/cache.js';
import { parseDigiposHtml, pickQuotaFromObject } from '../utils/parsers.js';
import { stmts } from '../db/database.js';

/**
 * Digipos Telkomsel SIM card checking.
 *
 * The public page lives at:
 *   https://digipos.telkomsel.com/simcardchecking/{CODE}
 *
 * The page itself is an SPA shell; the real payload is fetched from an
 * internal JSON endpoint. We try a few strategies, in order:
 *
 *   1. If an internal API URL is reachable, use it (fastest, stable).
 *   2. Otherwise fetch the HTML and parse the inlined bootstrap JSON or
 *      visible quota text.
 *
 * Because Digipos sometimes throttles or returns partial responses, we:
 *   - cache aggressively (per-code TTL)
 *   - fall back to the last known good sample in SQLite if live fetch fails
 *
 * The parser is intentionally defensive — Telkomsel changes this page's
 * markup from time to time, and we'd rather return "null quota" than crash.
 */

const UA = 'MonitoringDashboard/1.0 (+https://example.local)';

export function buildUrl(code) {
  return `${config.digipos.baseUrl}${encodeURIComponent(code)}`;
}

// Pure parsers live in utils/parsers.js (parseDigiposHtml, pickQuotaFromObject)
// so they can be unit-tested without pulling in the DB / HTTP deps.

/**
 * Fetch + parse a single Digipos code. Uses cache; falls back to last DB row.
 */
export async function getDigipos(code, { force = false, deviceId = null } = {}) {
  const key = digiposKey(code);
  if (!force) {
    const cached = cacheGet(key);
    if (cached) return cached;
  }

  const url = buildUrl(code);
  try {
    const { statusCode, body, headers } = await request(url, {
      method: 'GET',
      headers: { 'user-agent': UA, accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
      bodyTimeout: config.digipos.httpTimeoutMs,
      headersTimeout: config.digipos.httpTimeoutMs,
    });

    const text = await body.text();
    if (statusCode >= 400) throw new Error(`digipos HTTP ${statusCode}`);

    const ctype = String(headers['content-type'] || '');
    let parsed = null;
    if (ctype.includes('application/json')) {
      try {
        parsed = pickQuotaFromObject(JSON.parse(text));
      } catch {
        parsed = null;
      }
    }
    if (!parsed) parsed = parseDigiposHtml(text);

    const record = {
      code,
      url,
      fetchedAt: new Date().toISOString(),
      httpStatus: statusCode,
      ...parsed,
      ok: !!parsed,
    };

    // Persist a sample — small blob, useful for trend charts.
    try {
      stmts.insertDigipos.run({
        device_id: deviceId,
        code,
        msisdn: record.msisdn || null,
        quota_label: record.quotaLabel || null,
        quota_remain_bytes: record.quotaRemainBytes ?? null,
        quota_total_bytes: record.quotaTotalBytes ?? null,
        expires_at: record.expiresAt || null,
        raw: text.length > 4000 ? text.slice(0, 4000) : text,
      });
    } catch (err) {
      logger.warn({ err: err.message, code }, 'digipos persist failed');
    }

    cacheSet(key, record, config.cache.digiposTtlSec);
    return record;
  } catch (err) {
    logger.warn({ err: err.message, code }, 'digipos fetch failed; using last known');
    // Degrade gracefully: return the last good sample from DB.
    const last = stmts.latestDigipos.get(code);
    if (!last) {
      const rec = { code, url, ok: false, error: err.message, fetchedAt: new Date().toISOString() };
      cacheSet(key, rec, 30);
      return rec;
    }
    return {
      code,
      url,
      ok: false,
      error: err.message,
      fetchedAt: new Date().toISOString(),
      stale: true,
      staleSince: last.sampled_at,
      msisdn: last.msisdn,
      quotaLabel: last.quota_label,
      quotaRemainBytes: last.quota_remain_bytes,
      quotaTotalBytes: last.quota_total_bytes,
      expiresAt: last.expires_at,
    };
  }
}

export async function getDigiposMany(codes, opts = {}) {
  const out = {};
  await Promise.all(
    codes.map(async (c) => {
      out[c] = await getDigipos(c, opts);
    }),
  );
  return out;
}
