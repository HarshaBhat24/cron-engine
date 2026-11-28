// src/state.js
// Lightweight JSON-based state persistence for cross-run job deduplication.
// Retains seen job IDs/links with a 7-day TTL to avoid re-screening and re-emailing identical jobs.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATE_FILE_PATH = process.env.STATE_FILE_PATH || path.resolve(process.cwd(), '.state.json');
const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const REPOST_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days for repost fingerprint
const REPOST_KEY_PREFIX = 'repost:';

function getJobKey(job) {
  if (!job) return '';
  return (
    job.link ||
    job.id ||
    `${(job.title || '').toLowerCase().trim()}|${(job.companyName || job.company || '').toLowerCase().trim()}`
  );
}

/**
 * Computes a secondary repost fingerprint (title|company|city|jdHash).
 * Returns '' if title, company, or description is missing so genuine new roles
 * without descriptions are never falsely suppressed as reposts.
 */
function getRepostKey(job) {
  if (!job) return '';
  const title = (job.title || '').toLowerCase().trim();
  const company = (job.companyName || job.company || '').toLowerCase().trim();
  const desc = (job.descriptionText || job.text || job.description || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  if (!title || !company || !desc) return '';

  const city = (job._location || job.location || '').split(',')[0].toLowerCase().trim();
  const jdHash = crypto.createHash('sha256').update(desc.slice(0, 400)).digest('hex').slice(0, 16);
  return `${REPOST_KEY_PREFIX}${title}|${company}|${city}|${jdHash}`;
}

function getEntryTtl(key) {
  return typeof key === 'string' && key.startsWith(REPOST_KEY_PREFIX) ? REPOST_TTL_MS : SEEN_TTL_MS;
}

function loadSeenJobs(filePath = STATE_FILE_PATH) {
  try {
    if (!fs.existsSync(filePath)) return new Map();
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    const now = Date.now();
    const seenMap = new Map();

    const entries = data.jobs || data;
    if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
      for (const [key, timestamp] of Object.entries(entries)) {
        if (typeof timestamp === 'number' && now - timestamp < getEntryTtl(key)) {
          seenMap.set(key, timestamp);
        }
      }
    }
    return seenMap;
  } catch (err) {
    console.warn(`[State] Warning: could not load state from ${filePath}: ${err.message}`);
    return new Map();
  }
}

function saveSeenJobs(seenMap, filePath = STATE_FILE_PATH) {
  try {
    const now = Date.now();
    const cleanObj = {};
    if (seenMap instanceof Map) {
      for (const [key, timestamp] of seenMap.entries()) {
        if (typeof timestamp === 'number' && now - timestamp < getEntryTtl(key)) {
          cleanObj[key] = timestamp;
        }
      }
    }
    fs.writeFileSync(
      filePath,
      JSON.stringify({ jobs: cleanObj, updatedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  } catch (err) {
    console.warn(`[State] Warning: could not save state to ${filePath}: ${err.message}`);
  }
}

function filterNewJobs(jobs, seenMap) {
  if (!Array.isArray(jobs)) return [];
  if (!seenMap || !(seenMap instanceof Map)) return jobs;
  return jobs.filter((job) => {
    const key = getJobKey(job);
    const repostKey = getRepostKey(job);
    if (key && seenMap.has(key)) return false;
    if (repostKey && seenMap.has(repostKey)) return false;
    return true;
  });
}

function markJobsSeen(jobs, seenMap) {
  if (!Array.isArray(jobs) || !seenMap || !(seenMap instanceof Map)) return;
  const now = Date.now();
  for (const job of jobs) {
    const key = getJobKey(job);
    if (key) {
      seenMap.set(key, now);
    }
    const repostKey = getRepostKey(job);
    if (repostKey) {
      seenMap.set(repostKey, now);
    }
  }
}

module.exports = {
  STATE_FILE_PATH,
  SEEN_TTL_MS,
  REPOST_TTL_MS,
  getJobKey,
  getRepostKey,
  loadSeenJobs,
  saveSeenJobs,
  filterNewJobs,
  markJobsSeen,
};
