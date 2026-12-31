'use strict';
/**
 * Editable harness surface validation, diffing, leakage tripwires, and
 * pairwise line-Jaccard diversity — adapted from google-research/harness2's
 * core/tree.py and core/context.py for claude-auto-dev.
 */

const DEFAULT_SURFACE = Object.freeze({
  name: 'claude-auto-dev',
  alwaysOnMaxBytes: 8192, // matches check:claude-md budget
  rejectEmptyAlwaysOn: true,
  requireSkillTriggers: true,
});

const LEAK_MARKERS = Object.freeze([
  'deterministic_eval_summary',
  'deterministic_eval_result',
  'expected_pass_rate',
  '"mustMatch"',
  '"mustNotMatch"',
  'answer_key',
  'grader_rubric',
]);

// Matches personal home directories in any OS spelling (same shape as check-no-home-paths.js).
const HOME_PATH_RE = /(?:[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}|\/home\/|\/Users\/)([A-Za-z0-9._-]+)/g;
const SAFE_PATH_SEGMENTS = new Set([
  'x', 'y', 'me', 'user', 'username', 'name', 'changeme', 'runner',
  'runneradmin', 'my-project', 'someone', 'yourname', 'you', 'foo', 'bar',
  'test', 'alice', 'bob', 'jdoe', 'johndoe', 'janedoe', 'jbloggs',
]);

// Grader words disallowed in practitioner-facing task/proposer prompts (harness2 BenchPrompts guard).
const GRADER_WORDS = Object.freeze(['benchmark', 'evaluation', 'grader', 'rubric', 'score']);

const COMPONENT_KEYS = Object.freeze([
  'systemPrompt',
  'guardrails',
  'memory',
  'toolGuidance',
  'skills',
  'subagents',
  'scripts',
  'hooks',
]);

/**
 * Normalize a harness snapshot into a canonical component map.
 * Always-on components: systemPrompt, guardrails, memory, toolGuidance.
 * On-demand/loop components: skills, subagents, scripts, hooks.
 */
function normalizeHarness(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('harness must be an object');
  }
  const c = input.components && typeof input.components === 'object' ? input.components : input;
  const toStr = (v) => (typeof v === 'string' ? v : '');
  const toMap = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (typeof val === 'string') out[k] = val;
      else if (val && typeof val === 'object') out[k] = JSON.stringify(val);
    }
    return out;
  };
  return {
    id: String(input.id || 'unnamed'),
    label: String(input.label || input.id || 'unnamed'),
    origin: String(input.origin || 'manual'),
    components: {
      systemPrompt: toStr(c.systemPrompt),
      guardrails: toStr(c.guardrails),
      memory: toStr(c.memory),
      toolGuidance: toStr(c.toolGuidance),
      skills: toMap(c.skills),
      subagents: toMap(c.subagents),
      scripts: toMap(c.scripts),
      hooks: toMap(c.hooks),
    },
  };
}

function alwaysOnText(harness) {
  const c = normalizeHarness(harness).components;
  return [c.systemPrompt, c.guardrails, c.memory, c.toolGuidance]
    .filter((s) => s && s.trim().length > 0)
    .join('\n\n');
}

function flattenHarnessFiles(harness) {
  const c = normalizeHarness(harness).components;
  const files = {};
  if (c.systemPrompt) files['CLAUDE.md'] = c.systemPrompt;
  if (c.guardrails) files['guardrails.md'] = c.guardrails;
  if (c.memory) files['memory.md'] = c.memory;
  if (c.toolGuidance) files['tool_guidance.md'] = c.toolGuidance;
  for (const [name, body] of Object.entries(c.skills)) files[`skills/${name}/SKILL.md`] = body;
  for (const [name, body] of Object.entries(c.subagents)) files[`agents/${name}.md`] = body;
  for (const [name, body] of Object.entries(c.scripts)) files[`scripts/${name}`] = body;
  for (const [name, body] of Object.entries(c.hooks)) files[`hooks/${name}`] = body;
  return files;
}

function totalBytes(harness) {
  const files = flattenHarnessFiles(harness);
  let bytes = 0;
  for (const body of Object.values(files)) bytes += Buffer.byteLength(body, 'utf8');
  return bytes;
}

function alwaysOnBytes(harness) {
  return Buffer.byteLength(alwaysOnText(harness), 'utf8');
}

function findHomePathLeaks(text) {
  const hits = [];
  const src = String(text || '');
  HOME_PATH_RE.lastIndex = 0;
  let m;
  while ((m = HOME_PATH_RE.exec(src)) !== null) {
    const seg = m[1];
    if (SAFE_PATH_SEGMENTS.has(seg.toLowerCase()) || /^[.]{2,}$/.test(seg)) continue;
    hits.push(m[0]);
  }
  return hits;
}

function findLeakMarkers(text, extraMarkers = []) {
  const src = String(text || '');
  const hits = [];
  for (const marker of [...LEAK_MARKERS, ...extraMarkers]) {
    if (src.includes(marker)) hits.push(marker);
  }
  return hits;
}

/**
 * Validate a harness snapshot against SurfaceSpec invariants.
 * Returns { ok, errors, stats }.
 */
function validateHarness(harness, opts = {}) {
  const cfg = { ...DEFAULT_SURFACE, ...opts };
  const h = normalizeHarness(harness);
  const errors = [];
  const body = alwaysOnText(h);
  const onBytes = Buffer.byteLength(body, 'utf8');
  const allFiles = flattenHarnessFiles(h);

  if (cfg.rejectEmptyAlwaysOn && body.trim().length === 0) {
    errors.push('always-on text is empty; a harness must carry at least one standing instruction');
  }
  if (onBytes > cfg.alwaysOnMaxBytes) {
    errors.push(`always-on text is ${onBytes} bytes, exceeding ${cfg.alwaysOnMaxBytes}-byte budget`);
  }

  for (const [skillName, skillBody] of Object.entries(h.components.skills)) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(skillName)) {
      errors.push(`skill name "${skillName}" must be lowercase kebab/snake case`);
    }
    if (!skillBody.trim()) {
      errors.push(`skill "${skillName}" has an empty body`);
    }
    if (cfg.requireSkillTriggers && !body.includes(skillName)) {
      errors.push(`skill "${skillName}" is never named in always-on text (untriggered dead skill)`);
    }
  }

  for (const [hookName, hookBody] of Object.entries(h.components.hooks)) {
    if (hookName.endsWith('.json')) {
      try {
        const parsed = JSON.parse(hookBody);
        if (!parsed || typeof parsed !== 'object' || !parsed.hooks) {
          errors.push(`hook "${hookName}" must contain a top-level "hooks" object`);
        }
      } catch (e) {
        errors.push(`hook "${hookName}" is not valid JSON: ${e.message}`);
      }
    }
  }

  for (const [rel, content] of Object.entries(allFiles)) {
    const markers = findLeakMarkers(content, opts.extraLeakMarkers || []);
    if (markers.length) {
      errors.push(`${rel} contains grader/answer-key leakage marker(s): ${markers.join(', ')}`);
    }
    const homeLeaks = findHomePathLeaks(content);
    if (homeLeaks.length) {
      errors.push(`${rel} contains personal home path(s): ${homeLeaks.slice(0, 3).join(', ')}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      alwaysOnBytes: onBytes,
      totalBytes: totalBytes(h),
      fileCount: Object.keys(allFiles).length,
      skills: Object.keys(h.components.skills).length,
      subagents: Object.keys(h.components.subagents).length,
      scripts: Object.keys(h.components.scripts).length,
      hooks: Object.keys(h.components.hooks).length,
    },
  };
}

/**
 * Validate that practitioner-facing prompt text carries no grader vocabulary.
 */
function assertAnswerFreeText(label, text) {
  const low = String(text || '').toLowerCase();
  const found = GRADER_WORDS.filter((w) => new RegExp(`\\b${w}\\b`).test(low));
  if (found.length) {
    throw new Error(`${label} must describe the work, not measurement (found: ${found.join(', ')})`);
  }
}

/**
 * Diff two harness snapshots across all 8 component surfaces.
 */
function diffHarnesses(before, after) {
  const a = flattenHarnessFiles(before);
  const b = flattenHarnessFiles(after);
  const added = Object.keys(b).filter((k) => !(k in a)).sort();
  const removed = Object.keys(a).filter((k) => !(k in b)).sort();
  const modified = Object.keys(a).filter((k) => k in b && a[k] !== b[k]).sort();
  const beforeOn = alwaysOnBytes(before);
  const afterOn = alwaysOnBytes(after);
  const beforeTot = totalBytes(before);
  const afterTot = totalBytes(after);
  return {
    identical: added.length === 0 && removed.length === 0 && modified.length === 0,
    added,
    removed,
    modified,
    alwaysOnByteDelta: afterOn - beforeOn,
    totalByteDelta: afterTot - beforeTot,
  };
}

/**
 * Pairwise line-Jaccard similarity across a map of harnesses (mirrors harness2/core/tree.py:diversity).
 */
function diversity(harnessesById) {
  const names = Object.keys(harnessesById).sort();
  if (names.length < 2) {
    return { n: names.length, distinctCount: names.length, meanLineJaccard: 1.0 };
  }
  const lineSets = {};
  const sigs = new Set();
  for (const name of names) {
    const files = flattenHarnessFiles(harnessesById[name]);
    const set = new Set();
    const parts = [];
    for (const rel of Object.keys(files).sort()) {
      parts.push(`${rel}=${files[rel]}`);
      for (const ln of files[rel].split('\n')) {
        const t = ln.trim();
        if (t) set.add(`${rel}:${t}`);
      }
    }
    lineSets[name] = set;
    sigs.add(parts.join('\0'));
  }
  const sims = [];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const sa = lineSets[names[i]];
      const sb = lineSets[names[j]];
      let inter = 0;
      for (const x of sa) if (sb.has(x)) inter++;
      const union = sa.size + sb.size - inter;
      sims.push(union === 0 ? 1.0 : inter / union);
    }
  }
  const mean = sims.reduce((acc, v) => acc + v, 0) / sims.length;
  return {
    n: names.length,
    distinctCount: sigs.size,
    meanLineJaccard: Number(mean.toFixed(4)),
  };
}

/**
 * Render a harness snapshot into the exact system prompt text sent to an executor.
 * Skills are advertised by name + first line only (on-demand disclosure) unless matched.
 */
function renderSystemPrompt(harness, taskPrompt = '') {
  const h = normalizeHarness(harness);
  const parts = [];
  const base = alwaysOnText(h);
  if (base) parts.push(base);

  const skillEntries = Object.entries(h.components.skills);
  if (skillEntries.length > 0) {
    const lowTask = String(taskPrompt || '').toLowerCase();
    const advertised = [];
    const loaded = [];
    for (const [name, body] of skillEntries) {
      const descMatch = body.match(/^description:\s*["']?(.+?)["']?\s*$/m);
      const desc = descMatch ? descMatch[1].trim() : `workflow for ${name}`;
      advertised.push(`- ${name}: ${desc}`);
      // Load skill body on demand if task mentions skill name or key trigger tokens
      const tokens = name.split(/[-_]/).filter((t) => t.length >= 4);
      if (lowTask.includes(name) || tokens.some((t) => lowTask.includes(t))) {
        loaded.push(`## Loaded Skill: ${name}\n${body.trim()}`);
      }
    }
    parts.push(`# Available Skills\n${advertised.join('\n')}`);
    if (loaded.length) parts.push(loaded.join('\n\n'));
  }

  const scriptNames = Object.keys(h.components.scripts);
  if (scriptNames.length > 0) {
    parts.push(`# Available Helper Scripts\n${scriptNames.map((s) => `- scripts/${s}`).join('\n')}`);
  }

  return parts.join('\n\n---\n\n');
}

/**
 * Compose two harnesses (e.g., INV + DOM) cleanly without duplicating identical lines.
 */
function mergeHarnesses(base, inv, dom, id = 'composed') {
  const b = normalizeHarness(base);
  const i = normalizeHarness(inv);
  const d = normalizeHarness(dom);

  const mergeText = (baseStr, aStr, bStr) => {
    const baseLines = new Set(baseStr.split('\n').map((l) => l.trim()).filter(Boolean));
    const additions = [];
    const seen = new Set(baseLines);
    for (const src of [aStr, bStr]) {
      for (const rawLine of src.split('\n')) {
        const t = rawLine.trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        additions.push(rawLine);
      }
    }
    if (!additions.length) return baseStr;
    return baseStr.trim() ? `${baseStr.trimEnd()}\n${additions.join('\n')}` : additions.join('\n');
  };

  return normalizeHarness({
    id,
    label: `Composed (${i.id} + ${d.id})`,
    origin: 'compose',
    components: {
      systemPrompt: mergeText(b.components.systemPrompt, i.components.systemPrompt, d.components.systemPrompt),
      guardrails: mergeText(b.components.guardrails, i.components.guardrails, d.components.guardrails),
      memory: mergeText(b.components.memory, i.components.memory, d.components.memory),
      toolGuidance: mergeText(b.components.toolGuidance, i.components.toolGuidance, d.components.toolGuidance),
      skills: { ...b.components.skills, ...i.components.skills, ...d.components.skills },
      subagents: { ...b.components.subagents, ...i.components.subagents, ...d.components.subagents },
      scripts: { ...b.components.scripts, ...i.components.scripts, ...d.components.scripts },
      hooks: { ...b.components.hooks, ...i.components.hooks, ...d.components.hooks },
    },
  });
}

module.exports = {
  DEFAULT_SURFACE,
  LEAK_MARKERS,
  GRADER_WORDS,
  COMPONENT_KEYS,
  normalizeHarness,
  alwaysOnText,
  alwaysOnBytes,
  totalBytes,
  flattenHarnessFiles,
  findHomePathLeaks,
  findLeakMarkers,
  validateHarness,
  assertAnswerFreeText,
  diffHarnesses,
  diversity,
  renderSystemPrompt,
  mergeHarnesses,
};
