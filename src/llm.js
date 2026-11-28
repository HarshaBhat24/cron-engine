// src/llm.js
// Batch LLM-based JD experience screening using Groq's OpenAI-compatible API.

'use strict';

const {
  GROQ_API_KEY,
  GROQ_MODELS,
  GROQ_ENDPOINT,
  JD_SYSTEM_PROMPT,
} = require('./config');

const BATCH_MAX_DESC_CHARS = 15000;
const MAX_429_RETRIES = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseGroqRetryMs(errText) {
  const secMatch = errText.match(/try again in ([\d.]+)s/i);
  if (secMatch) return Math.ceil(parseFloat(secMatch[1]) * 1000) + 300;

  const msMatch = errText.match(/try again in ([\d.]+)ms/i);
  if (msMatch) return Math.ceil(parseFloat(msMatch[1])) + 300;

  return null;
}

/**
 * Prepares description preserving both the beginning (context/role) and the
 * end (where qualifications and years of experience requirements typically reside).
 */
function prepareDescription(rawDesc, maxChars) {
  const desc = (rawDesc || '').trim();
  if (desc.length <= maxChars) return desc;

  const separator = '\n\n... [middle truncated] ...\n\n';
  const availableChars = maxChars - separator.length;
  if (availableChars <= 0) return desc.slice(0, maxChars);

  const headChars = Math.floor(availableChars / 2);
  const tailChars = availableChars - headChars;

  return desc.slice(0, headChars) + separator + desc.slice(-tailChars);
}

/**
 * Evaluates a batch of jobs in a single LLM request.
 * Returns an array of booleans corresponding to each job in jobsBatch (true = keep, false = exclude).
 *
 * @param {object[]} jobsBatch
 * @returns {Promise<boolean[]>}
 */
async function checkJDBatchWithLLM(jobsBatch) {
  if (!GROQ_API_KEY || !jobsBatch || jobsBatch.length === 0) {
    return (jobsBatch || []).map(() => true);
  }

  // Calculate per-job character limit to strictly cap total prompt size
  const maxCharsPerJob = Math.min(3000, Math.floor(BATCH_MAX_DESC_CHARS / jobsBatch.length));

  const itemsToEvaluate = jobsBatch.map((job, index) => {
    const desc = (job.description || job.descriptionText || job.text || '').trim();
    return {
      index,
      id: index,
      title: job.title || 'Unknown Title',
      company: job.companyName || job.company || 'Unknown Company',
      description: prepareDescription(desc, maxCharsPerJob),
    };
  });

  const prompt = `Evaluate the following batch of ${itemsToEvaluate.length} jobs for required experience level. Target audience is early career (0 to 2 years experience or unspecified/ambiguous experience).

${itemsToEvaluate.map(item => `--- JOB ID ${item.id} ---
Title: ${item.title}
Company: ${item.company}
Description:
${item.description || '(No description provided)'}`).join('\n\n')}

Rules for each job:
- Return "verdict": 1 IF required experience is 0 TO 2 YEARS (e.g. 0-1 years, 0-2 years, 1-2 years, 2 years, entry level, freshers, graduate, intern).
- Return "verdict": 1 IF required experience is NOT mentioned, UNKNOWN, AMBIGUOUS, UNSPECIFIED, or CANNOT BE DECIDED from the text (provided the title does not imply a senior/lead/manager role). When in doubt or uncertain, default to "verdict": 1 (include the job).
- Return "verdict": 0 ONLY IF required experience is CLEARLY / EXPLICITLY MORE THAN 2 YEARS (e.g. 3+ years, 4+ years, 2-5 years, 3-5 years, senior experience, 5+ yrs) OR if the job title/role explicitly indicates Senior, Lead, Manager, VP, AVP, Director, Head, Architect, or Level 2/3/4 (L2/L3/L4/IV).

Output MUST be a valid JSON object with key "results" containing an array of objects:
{"results": [{"id": 0, "verdict": 1, "reason": "short explanation"}, ...]}`;

  for (const model of GROQ_MODELS) {
    let retriesLeft = MAX_429_RETRIES;

    while (true) {
      let resp;
      try {
        resp = await fetch(GROQ_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${GROQ_API_KEY}`,
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: JD_SYSTEM_PROMPT },
              { role: 'user', content: prompt },
            ],
            response_format: { type: 'json_object' },
            temperature: 0,
          }),
        });
      } catch (err) {
        console.warn(`  [LLM Error] ${model} network error: ${err.message}. Trying next model...`);
        break;
      }

      if (resp.status === 429) {
        const errText = await resp.text().catch(() => '');
        if (retriesLeft > 0) {
          const attempt = MAX_429_RETRIES - retriesLeft + 1;
          const parsedWait = parseGroqRetryMs(errText);
          const waitMs = parsedWait ?? Math.min(2000 * Math.pow(2, attempt - 1), 30_000);
          console.warn(`  [LLM Retry] ${model} rate-limited (429). Attempt ${attempt}/${MAX_429_RETRIES}. Waiting ${(waitMs / 1000).toFixed(1)}s then retrying...`);
          await sleep(waitMs);
          retriesLeft--;
          continue;
        }
        console.warn(`  [LLM Fallback] ${model} rate limit retries exhausted. Trying next model...`);
        break;
      }

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => String(resp.status));
        console.warn(`  [LLM Fallback] ${model} HTTP ${resp.status}: ${errBody.slice(0, 100)}. Trying next model...`);
        break;
      }

      let data;
      try {
        data = await resp.json();
      } catch (err) {
        console.warn(`  [LLM Error] ${model} JSON parse error: ${err.message}. Trying next model...`);
        break;
      }

      const content = data?.choices?.[0]?.message?.content || '';
      try {
        // Strip code fences if the model wrapped output in ```json ... ```
        const cleanedContent = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const parsed = JSON.parse(cleanedContent);
        const resultsArr = parsed.results || parsed.jobs || (Array.isArray(parsed) ? parsed : null);

        if (Array.isArray(resultsArr)) {
          if (resultsArr.length < jobsBatch.length) {
            console.warn(`  [LLM Warning] ${model} returned ${resultsArr.length} items for batch of ${jobsBatch.length}. Missing items will default to KEPT.`);
          }

          const keepMap = new Map();
          for (const item of resultsArr) {
            const v = item.verdict === 1 || item.verdict === '1' || item.verdict === true;
            keepMap.set(Number(item.id), v);
            const jobObj = jobsBatch[Number(item.id)];
            if (jobObj) {
              const status = v ? '✓ KEPT' : '✗ REJECTED by LLM';
              const company = jobObj.companyName || jobObj.company || 'Unknown Company';
              const link = jobObj.link || jobObj.jobUrl || jobObj.url || 'No link provided';
              console.log(`  [LLM Check] [Model: ${model}] "${jobObj.title}" @ "${company}" -> ${status} | Reason: ${item.reason || 'Evaluated'}`);
              console.log(`              Link: ${link}`);
            }
          }

          return jobsBatch.map((jobObj, idx) => {
            if (keepMap.has(idx)) {
              return keepMap.get(idx);
            }
            const fallbackLink = jobObj.link || jobObj.jobUrl || jobObj.url || 'No link provided';
            console.warn(`  [LLM Warning] Job #${idx} ("${jobObj.title}") was missing in LLM response. Defaulting to KEPT.\n                Link: ${fallbackLink}`);
            return true;
          });
        }
      } catch (_) {
        console.warn(`  [LLM Warning] ${model} failed to parse batch output. Trying next model...`);
        break;
      }
      break;
    }
  }

  console.warn('  [LLM Warning] All fallback models failed for batch. Defaulting to keep all jobs in batch.');
  return jobsBatch.map(() => true);
}

module.exports = { checkJDBatchWithLLM, sleep };
