'use strict';
/**
 * phase-tag.js - which phase of work a run was dispatched for: build, verify
 * or review. One vocabulary for the launchers that set it, the hook that
 * records it and work-cost.js, which splits spend by it.
 *
 * THE RULE. A phase is an explicit tag set at dispatch, never inferred from
 * prompt text. A run with no tag, or with a tag outside PHASES, is `untagged`.
 * An invalid value is never mapped to `build`, because build is the phase most
 * runs would be guessed into, and a guess there hides exactly the verification
 * and review share this tag exists to measure.
 *
 * WHERE EACH RUN GETS ITS TAG
 *   headless worker   headless-worker.js start --phase P sets AUTODEV_PHASE in
 *                     the worker's env and stores `phase` in its ledger record
 *   unattended worker unattended-worker.js enqueue --phase P stores it in the
 *                     record's launch options, and launch passes it to the
 *                     headless start above
 *   any session       AUTODEV_PHASE in the env the CLI starts with. The
 *                     SessionStart hook session-register.js copies it into the
 *                     session's registry record as `phase`
 *   subagent spawn    the spawn's description, or else its prompt, starts with
 *                     `[phase:P]` (the CLI keeps the description in the
 *                     subagent's meta.json and the prompt as the first row of
 *                     its transcript). With no tag there, an agent type listed
 *                     in AGENT_PHASES carries its declared phase. Every other
 *                     spawn is untagged: a subagent does not inherit its
 *                     parent's phase.
 */

const PHASES = Object.freeze(['build', 'verify', 'review']);
const UNTAGGED = 'untagged';
const ENV = 'AUTODEV_PHASE';

/**
 * The phase each agent this plugin ships was written for. A declaration about
 * the agent's single purpose, made where the agent is defined, not a reading of
 * what one spawn asked it to do. Agents with more than one use (researcher) are
 * not listed.
 */
const AGENT_PHASES = Object.freeze({
    'code-reviewer': 'review',
    'plan-reviewer': 'review',
    'security-scanner': 'review',
});

/** A phase from PHASES, or null when value is anything else (case and spaces are not forgiven). */
function valid(value) {
    return typeof value === 'string' && PHASES.includes(value) ? value : null;
}

/** The phase a record carries: one of PHASES, else UNTAGGED. */
function normalise(value) {
    return valid(value) || UNTAGGED;
}

/** The phase in an env: AUTODEV_PHASE when it is one of PHASES, else UNTAGGED. */
function fromEnv(env) {
    return normalise(env && env[ENV]);
}

const DESC_TAG = /^\s*\[phase:([^\]]*)\]/;

/**
 * The phase of one subagent spawn, from its meta.json fields and the first
 * user message of its transcript (the spawn's prompt). First match decides:
 *   1. a `[phase:P]` prefix on the description
 *   2. a `[phase:P]` prefix at the very start of the prompt. A fixed-form tag
 *      the dispatcher wrote, not a reading of the prompt: a tag anywhere else
 *      in it is not a tag
 *   3. the agent type (plugin prefix ignored) in AGENT_PHASES
 * A tag whose P is invalid is UNTAGGED, never a fall through to a later rule.
 */
function ofSpawn(meta, prompt) {
    const m = meta && typeof meta === 'object' && typeof meta.description === 'string' ? DESC_TAG.exec(meta.description) : null;
    if (m) return normalise(m[1]);
    const p = typeof prompt === 'string' ? DESC_TAG.exec(prompt) : null;
    if (p) return normalise(p[1]);
    const type = meta && typeof meta === 'object' && typeof meta.agentType === 'string' ? meta.agentType.split(':').pop() : '';
    return Object.prototype.hasOwnProperty.call(AGENT_PHASES, type) ? AGENT_PHASES[type] : UNTAGGED;
}

module.exports = { PHASES, UNTAGGED, ENV, AGENT_PHASES, valid, normalise, fromEnv, ofSpawn };
