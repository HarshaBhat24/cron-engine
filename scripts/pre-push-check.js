// scripts/pre-push-check.js
// Full pre-push verification:
//   1. Syntax-checks all JS files (node --check)
//   2. Runs the full test suite (node --test test/*.test.js)
//   3. Verifies sensitive/state files (.env, .state.json) are not tracked by git
//   4. Syncs AUTO-SYNC sections in README.md and GEMINI.md with live code/config

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const IS_GIT_HOOK = process.argv.includes('--hook');

function listJsFiles(dir) {
  const fullDir = path.join(ROOT, dir);
  if (!fs.existsSync(fullDir)) return [];
  return fs
    .readdirSync(fullDir)
    .filter((f) => f.endsWith('.js'))
    .sort()
    .map((f) => path.join(dir, f));
}

function runStep(label, cmd, args) {
  console.log(`\n[Pre-Push] ${label}...`);
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status}`);
  }
}

function replaceAutoSyncBlock(content, blockName, newBody) {
  const startTag = `<!-- AUTO-SYNC:START ${blockName} -->`;
  const endTag = `<!-- AUTO-SYNC:END ${blockName} -->`;
  const startIdx = content.indexOf(startTag);
  const endIdx = content.indexOf(endTag);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing or malformed AUTO-SYNC markers for "${blockName}"`);
  }

  const before = content.slice(0, startIdx + startTag.length);
  const after = content.slice(endIdx);
  return `${before}\n${newBody}\n${after}`;
}

function formatCodeList(items) {
  return items.map((item) => `\`${item}\``).join(', ');
}

function buildDefaultsBlock(config, state) {
  const lines = [
    `- **Default search locations (\`DEFAULT_SEARCH_LOCATIONS\`):** ${formatCodeList(config.DEFAULT_SEARCH_LOCATIONS)}`,
    `- **Default excluded companies (\`DEFAULT_COMPANY_EXCLUDE\`):** ${formatCodeList(config.DEFAULT_COMPANY_EXCLUDE)}`,
    `- **Max experience years (\`MAX_YEARS\`):** \`${config.MAX_YEARS}\``,
    `- **LLM fallback chain (\`GROQ_MODELS\`):** ${config.GROQ_MODELS.map((m) => `\`${m}\``).join(' -> ')}`,
    `- **LLM batch size (\`LLM_BATCH_SIZE\`):** \`${config.LLM_BATCH_SIZE}\``,
    `- **Mail batch size (\`MAIL_BATCH_SIZE\`):** \`${config.MAIL_BATCH_SIZE}\` (all jobs in 1 email; set \`> 1\` to split into batches)`,
    `- **State TTLs (\`SEEN_TTL_MS\` / \`REPOST_TTL_MS\`):** \`${state.SEEN_TTL_MS / (24 * 60 * 60 * 1000)}\` days primary / \`${state.REPOST_TTL_MS / (24 * 60 * 60 * 1000)}\` days repost fingerprint`,
  ];
  return lines.join('\n');
}

const FILE_DESCRIPTIONS = {
  'job-digest.js': 'Main entry runner delegating to `src/index.js`',
  'src/index.js': 'Pipeline orchestrator (scrape -> title filter -> dedup -> company filter -> state dedup -> LLM screen -> Gmail dispatch)',
  'src/apify.js': 'Apify LinkedIn scraper client with multi-token quota fallback & per-run caching',
  'src/config.js': 'Environment variable parsing and centralized defaults',
  'src/email.js': 'HTML digest builder, subject formatter, and Gmail API sender',
  'src/filter.js': 'Title keyword/seniority filter, description years check, company exclusion, and deduplication',
  'src/llm.js': 'Groq LLM batch JD screener with 429 retry/backoff and model fallback chain',
  'src/state.js': 'Cross-run `.state.json` persistence with 7-day primary & 3-day repost TTL pruning',
  'scripts/get-refresh-token.js': 'One-time Gmail OAuth2 loopback token generator (`npm run auth`)',
  'scripts/pre-push-check.js': 'Full pre-push verification & `README.md` / `GEMINI.md` sync (`npm run prepush`)',
  'test/filter.test.js': 'Automated unit & integration tests (`npm test`)',
  '.github/workflows/digest.yml': 'GitHub Actions manual workflow (`workflow_dispatch`)',
  'GEMINI.md': 'Project context and master prompt for AI assistants',
  'env.example': 'Environment variable template',
};

function buildStructureBlock() {
  const srcFiles = listJsFiles('src').filter((f) => f !== 'src/index.js');
  const orderedFiles = [
    'job-digest.js',
    'src/index.js',
    ...srcFiles,
    ...listJsFiles('scripts'),
    ...listJsFiles('test'),
    '.github/workflows/digest.yml',
    'GEMINI.md',
    'env.example',
  ].filter((f) => fs.existsSync(path.join(ROOT, f)));

  return orderedFiles
    .map((file) => {
      const desc = FILE_DESCRIPTIONS[file] || 'Project file';
      return `- \`${file}\` - ${desc}`;
    })
    .join('\n');
}

function buildGeminiRepoMap(config, pkg) {
  const srcList = listJsFiles('src').map((f) => path.basename(f));
  const scriptList = listJsFiles('scripts').map((f) => path.basename(f));
  const testList = listJsFiles('test').map((f) => path.basename(f));
  const npmScripts = Object.entries(pkg.scripts || {})
    .map(([name, cmd]) => `\`${name}\` (\`${cmd}\`)`)
    .join(', ');

  return [
    '- **Entrypoint:** `job-digest.js` -> `src/index.js`',
    `- **Source modules (\`src/\`):** ${formatCodeList(srcList)}`,
    `- **Scripts (\`scripts/\`):** ${formatCodeList(scriptList)}`,
    `- **Test files (\`test/\`):** ${formatCodeList(testList)}`,
    `- **NPM scripts:** ${npmScripts}`,
    `- **Groq fallback chain (\`GROQ_MODELS\`):** ${config.GROQ_MODELS.map((m) => `\`${m}\``).join(' -> ')}`,
    `- **Default excluded companies (\`DEFAULT_COMPANY_EXCLUDE\`):** ${formatCodeList(config.DEFAULT_COMPANY_EXCLUDE)}`,
    `- **Default search locations (\`DEFAULT_SEARCH_LOCATIONS\`):** ${formatCodeList(config.DEFAULT_SEARCH_LOCATIONS)}`,
  ].join('\n');
}

function syncDocs() {
  console.log('\n[Pre-Push] Syncing README.md and GEMINI.md with codebase...');
  const config = require('../src/config');
  const state = require('../src/state');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  const updatedFiles = [];

  const readmePath = path.join(ROOT, 'README.md');
  const oldReadme = fs.readFileSync(readmePath, 'utf8');
  let newReadme = replaceAutoSyncBlock(oldReadme, 'defaults', buildDefaultsBlock(config, state));
  newReadme = replaceAutoSyncBlock(newReadme, 'structure', buildStructureBlock());
  if (newReadme !== oldReadme) {
    fs.writeFileSync(readmePath, newReadme, 'utf8');
    updatedFiles.push('README.md');
  }

  const geminiPath = path.join(ROOT, 'GEMINI.md');
  if (fs.existsSync(geminiPath)) {
    const oldGemini = fs.readFileSync(geminiPath, 'utf8');
    const newGemini = replaceAutoSyncBlock(oldGemini, 'repo-map', buildGeminiRepoMap(config, pkg));
    if (newGemini !== oldGemini) {
      fs.writeFileSync(geminiPath, newGemini, 'utf8');
      updatedFiles.push('GEMINI.md');
    }
  }

  if (updatedFiles.length > 0) {
    console.log(`[Pre-Push] Updated: ${updatedFiles.join(', ')}`);
    if (IS_GIT_HOOK) {
      throw new Error(
        `Documentation updated (${updatedFiles.join(', ')}). Please review, stage, and commit before pushing.`
      );
    }
  } else {
    console.log('[Pre-Push] README.md and GEMINI.md are already up to date.');
  }
}

function checkTrackedSecrets() {
  console.log('\n[Pre-Push] Checking for tracked secret/state files...');
  const res = spawnSync('git', ['ls-files', '.env', '.state.json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error('Failed to run git ls-files');
  }
  const tracked = (res.stdout || '').trim();
  if (tracked) {
    throw new Error(`Sensitive/state file(s) tracked in git:\n${tracked}`);
  }
  console.log('[Pre-Push] No tracked .env or .state.json files.');
}

function main() {
  const jsFiles = [
    'job-digest.js',
    ...listJsFiles('src'),
    ...listJsFiles('scripts'),
    ...listJsFiles('test'),
  ];

  console.log(`[Pre-Push] Syntax checking ${jsFiles.length} JS file(s)...`);
  for (const file of jsFiles) {
    const res = spawnSync(process.execPath, ['--check', file], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (res.status !== 0) {
      throw new Error(`Syntax check failed for ${file}`);
    }
  }
  console.log('[Pre-Push] All JS files passed syntax check.');

  const testFiles = listJsFiles('test');
  for (const testFile of testFiles) {
    runStep(`Running ${testFile}`, process.execPath, [testFile]);
  }

  checkTrackedSecrets();
  syncDocs();

  console.log('\n[Pre-Push] All checks passed!');
}

try {
  main();
} catch (err) {
  console.error(`\n[Pre-Push FAILED] ${err.message}`);
  process.exit(1);
}
