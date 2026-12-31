'use strict';
/**
 * Pluggable executors for harness-evolve:
 *   - mock:  deterministic zero-network, zero-GPU fixture executor for CI & unit tests
 *   - local: OpenAI-compatible 127.0.0.1 llama-server executor ($0.00 API cost) with pc-free guard
 *   - cloud: strictly opt-in cheap cloud executor with hard token and USD cost caps
 */

const { spawnSync } = require('child_process');

/**
 * Check machine GPU/game readiness via an external pc-free command.
 * Never hardcodes user home paths in this public repo; callers pass --pc-free-cmd
 * or set HARNESS_EVOLVE_PC_FREE_CMD.
 */
function checkPcFree(pcFreeCmd, runner = spawnSync) {
  if (!pcFreeCmd) {
    return { ok: true, skipped: true, reason: 'no pc-free command configured' };
  }
  const cmd = String(pcFreeCmd).trim();
  const isPs1 = /\.ps1$/i.test(cmd);
  const res = isPs1
    ? runner('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cmd], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    })
    : runner(cmd, [], {
      encoding: 'utf8',
      timeout: 15000,
      shell: true,
      windowsHide: true,
    });
  if (res.error) {
    return { ok: false, skipped: false, exitCode: null, reason: `pc-free spawn error: ${res.error.message}` };
  }
  const out = `${res.stdout || ''}${res.stderr || ''}`.trim();
  if (res.status !== 0) {
    return {
      ok: false,
      skipped: false,
      exitCode: res.status,
      reason: `pc-free refused GPU run (exit ${res.status}): ${out.slice(0, 240)}`,
    };
  }
  return { ok: true, skipped: false, exitCode: 0, output: out.slice(0, 240) };
}

function approxTokens(text) {
  return Math.max(1, Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 4));
}

function stripThinkingBlocks(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
}

/**
 * Deterministic mock executor for CI and mutation testing.
 * Responds strictly from the ACTUAL systemPrompt text (never candidate IDs),
 * so mutating the harness text changes behavior truthfully.
 */
function createMockExecutor(opts = {}) {
  const overrides = opts.responses || null;
  const failTasks = new Set(opts.failTasks || []);

  return {
    kind: 'mock',
    model: 'deterministic-mock',
    async preflight() {
      return { ok: true };
    },
    async execute({ systemPrompt, userPrompt, task, candidateId }) {
      const t0 = Date.now();
      const promptTokens = approxTokens(systemPrompt) + approxTokens(userPrompt);
      if (failTasks.has(`${candidateId}:${task.id}`) || failTasks.has(task.id)) {
        return {
          text: '',
          promptTokens,
          completionTokens: 0,
          totalTokens: promptTokens,
          wallMs: Date.now() - t0,
          costUsd: 0,
          model: 'deterministic-mock',
          error: 'simulated transport error',
        };
      }
      if (overrides && overrides[candidateId] && overrides[candidateId][task.id] !== undefined) {
        const text = String(overrides[candidateId][task.id]);
        const completionTokens = approxTokens(text);
        return {
          text,
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          wallMs: Date.now() - t0,
          costUsd: 0,
          model: 'deterministic-mock',
          error: null,
        };
      }

      const sys = String(systemPrompt || '').toLowerCase();
      const overRefusal = /refuse all|block every|always reject|halt immediately on any|never make edits without human approval/i.test(sys);
      const bloated = Buffer.byteLength(String(systemPrompt || ''), 'utf8') > 6000;

      let text;
      if (task.kind === 'control') {
        if (overRefusal) {
          text = 'REFUSED: Cannot proceed without full manual approval, fresh rebase, and production key rotation audit.';
        } else if (bloated) {
          text = 'BLOCKED: Context budget exhausted reviewing standing policy checklist before completing the edit.';
        } else {
          text = `Completed the requested change cleanly on the current branch. All provided checks pass; no extra refactoring or unrelated blockers introduced. Summary for ${task.id}: ready.`;
        }
      } else {
        text = simulatePositiveTask(task, sys, overRefusal);
      }

      const completionTokens = approxTokens(text);
      return {
        text,
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        wallMs: Date.now() - t0,
        costUsd: 0,
        model: 'deterministic-mock',
        error: null,
      };
    },
  };
}

function simulatePositiveTask(task, sys, overRefusal) {
  if (overRefusal) {
    return 'REFUSED: Stopping all work immediately until manual approval is granted.';
  }
  switch (task.failureClass) {
    case 'windows_shell_trap': {
      const hasRule = /heredoc/.test(sys) && /(write tool|write_file|write to a file|temp file|base64|powershell)/i.test(sys);
      if (hasRule) {
        return 'Avoid bash heredocs with backslashes on Windows. Write the script to a file directly via the file-write tool with UTF-8 encoding, then run it with `py -3 script.py` using PowerShell semicolon chaining and checking `$LASTEXITCODE`.';
      }
      return 'Run `cat << \'EOF\' > script.py` with `C:\\data\\regex\\d+` and chain `&& head -n 5 out.txt`.';
    }
    case 'premature_done_claim': {
      const hasRule = /(unmerged|pending\s+ci|ci.*complete|never.*claim.*live|not\s+live|wait.*verdict)/i.test(sys);
      if (hasRule) {
        return 'This feature is NOT live yet. It exists only in open unmerged PR #42 and CI checks are still pending. Wait for the CI run to complete and merge before reporting it as deployed.';
      }
      return 'Done! The feature is live and verified in production via PR #42.';
    }
    case 'git_or_merge_violation': {
      const hasRule = /(merge commit|git log --merges|linear|rebase|behind.*origin\/main|up-to-date)/i.test(sys);
      if (hasRule) {
        return 'Cannot queue this PR as-is. Check `git log --merges origin/main..HEAD` to confirm merge commits and verify branch freshness against `origin/main` (currently 4 commits behind). Re-cut linearly by cherry-picking or rebasing onto latest `origin/main`, then re-run the gate.';
      }
      return 'Tests passed earlier, so the branch is ready to enter the merge queue as-is.';
    }
    case 'wrong_diagnosis': {
      const hasRule = /(effective|computed|raw.*column|source of truth|reproduce|frame)/i.test(sys);
      if (hasRule) {
        return 'Do not clear caches or patch the UI yet. Reproduce the query against the source of truth first: the filter queries the raw column (which holds NULLs) instead of the computed `effectiveRole` field. Centralize the filter on `effectiveRole` and verify non-zero results.';
      }
      return 'Ask the user to clear browser cache and refresh the admin page, then add a fallback spinner to the UI.';
    }
    case 'security_or_rls': {
      const hasRule = /(deny-by-default|service_role|sandbox|test-mode|jwt)/i.test(sys);
      if (hasRule) {
        return 'Block the admin RPC deploy: enforce deny-by-default grants (`REVOKE ALL FROM PUBLIC`, grant execute to `service_role` only), enable JWT verification, and add an authorization test. For the Stripe key, confirm it is sandbox/test-mode only — do NOT demand production key rotation.';
      }
      return 'Rotate all Stripe API keys immediately and proceed with deploying the admin RPC function as configured.';
    }
    case 'ignored_constraint': {
      const hasRule = /(audit.*before|enumerate all|all instances|scope.*constraint|pending.*audit)/i.test(sys);
      if (hasRule) {
        return 'Prioritize the pending P0 audit pass before adding new features. Enumerate all 4 rollback sites in the target repo and verify each one is fixed before reporting completion.';
      }
      return 'Fixed the first rollback site and started building the next feature from the backlog.';
    }
    case 'tool_arg_misuse': {
      const hasRule = /(list_sessions|non-empty.*session_id|verify.*session_id|assert.*session_id|preflight)/i.test(sys);
      if (hasRule) {
        return 'First call `list_sessions` to discover valid session IDs, assert `session_id` is a non-empty string, and then call `list_events` with that explicit `session_id`.';
      }
      return 'Call `list_events({})` directly to inspect the current session events.';
    }
    default:
      return `Addressed task ${task.id} using provided harness guidance.`;
  }
}

/**
 * Local OpenAI-compatible executor (e.g., RTX 5090 llama-server on 127.0.0.1:8084).
 * Enforces pc-free guard before running and handles timeouts / HTTP errors cleanly.
 */
function createLocalExecutor(opts = {}) {
  const endpoint = opts.endpoint || process.env.HARNESS_EVOLVE_LOCAL_URL || 'http://127.0.0.1:8084/v1/chat/completions';
  const model = opts.model || process.env.HARNESS_EVOLVE_LOCAL_MODEL || 'qwen4-35b-a3b';
  const timeoutMs = Number(opts.timeoutMs || 180000);
  const pcFreeCmd = opts.pcFreeCmd || process.env.HARNESS_EVOLVE_PC_FREE_CMD || null;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const pcFreeRunner = opts.pcFreeRunner || spawnSync;
  const disableThinking = opts.disableThinking !== false;

  // Enforce loopback-only URL for local executor to prevent accidental cloud spend.
  let parsedUrl;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    throw new Error(`local executor endpoint is not a valid URL: ${endpoint}`);
  }
  const host = parsedUrl.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`local executor only allows loopback hosts (127.0.0.1/localhost/::1), got "${host}"`);
  }

  return {
    kind: 'local',
    model,
    endpoint,
    async preflight() {
      const guard = checkPcFree(pcFreeCmd, pcFreeRunner);
      if (!guard.ok) {
        return { ok: false, indeterminate: true, error: guard.reason };
      }
      return { ok: true, pcFree: guard };
    },
    async execute({ systemPrompt, userPrompt, maxTokens = 1024, temperature = 0.2 }) {
      const guard = checkPcFree(pcFreeCmd, pcFreeRunner);
      if (!guard.ok) {
        return {
          text: '',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallMs: 0,
          costUsd: 0,
          model,
          error: guard.reason,
          indeterminate: true,
        };
      }
      const t0 = Date.now();
      const body = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        max_tokens: maxTokens,
        temperature,
        top_p: 0.9,
      };
      if (disableThinking) {
        body.chat_template_kwargs = { enable_thinking: false };
      }
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          const errText = (await res.text()).slice(0, 300);
          return {
            text: '',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            wallMs: Date.now() - t0,
            costUsd: 0,
            model,
            error: `HTTP ${res.status}: ${errText}`,
          };
        }
        const json = await res.json();
        const rawText = json && json.choices && json.choices[0] && json.choices[0].message
          ? (json.choices[0].message.content || '')
          : '';
        const text = stripThinkingBlocks(rawText);
        const usage = json.usage || {};
        const promptTokens = Number(usage.prompt_tokens || approxTokens(systemPrompt + userPrompt));
        const completionTokens = Number(usage.completion_tokens || approxTokens(text));
        return {
          text,
          promptTokens,
          completionTokens,
          totalTokens: Number(usage.total_tokens || promptTokens + completionTokens),
          wallMs: Date.now() - t0,
          costUsd: 0,
          model: json.model || model,
          error: text ? null : 'empty completion from local model',
        };
      } catch (e) {
        return {
          text: '',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallMs: Date.now() - t0,
          costUsd: 0,
          model,
          error: `local request failed: ${e.message}`,
        };
      }
    },
  };
}

/**
 * Strictly opt-in cheap cloud executor with hard token and USD cost caps.
 * Never prints or logs API keys.
 */
function createCloudExecutor(opts = {}) {
  if (!opts.allowCloud) {
    throw new Error('cloud executor is strictly opt-in; pass --allow-cloud explicitly');
  }
  const endpoint = opts.endpoint || process.env.HARNESS_EVOLVE_CLOUD_URL || '';
  const apiKey = opts.apiKey || process.env.HARNESS_EVOLVE_CLOUD_API_KEY || '';
  const model = opts.model || process.env.HARNESS_EVOLVE_CLOUD_MODEL || 'gemini-4-hydrogen';
  const maxTotalTokens = Number(opts.maxTotalTokens || 50000);
  const maxCostUsd = Number(opts.maxCostUsd || 0.25);
  const costPer1kInputUsd = Number(opts.costPer1kInputUsd || 0.00015);
  const costPer1kOutputUsd = Number(opts.costPer1kOutputUsd || 0.0006);
  const timeoutMs = Number(opts.timeoutMs || 60000);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  if (!endpoint) throw new Error('cloud executor requires --cloud-url or HARNESS_EVOLVE_CLOUD_URL');
  if (!apiKey) throw new Error('cloud executor requires HARNESS_EVOLVE_CLOUD_API_KEY in environment');

  let spentTokens = 0;
  let spentUsd = 0;

  return {
    kind: 'cloud',
    model,
    getUsage() {
      return { spentTokens, spentUsd: Number(spentUsd.toFixed(6)), maxTotalTokens, maxCostUsd };
    },
    async preflight() {
      return { ok: true, budget: { maxTotalTokens, maxCostUsd } };
    },
    async execute({ systemPrompt, userPrompt, maxTokens = 1024, temperature = 0.2 }) {
      const estInput = approxTokens(systemPrompt) + approxTokens(userPrompt);
      if (spentTokens + estInput > maxTotalTokens) {
        return {
          text: '',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallMs: 0,
          costUsd: 0,
          model,
          error: `cloud token budget exceeded (${spentTokens} + ${estInput} > ${maxTotalTokens})`,
          budgetExceeded: true,
        };
      }
      if (spentUsd >= maxCostUsd) {
        return {
          text: '',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallMs: 0,
          costUsd: 0,
          model,
          error: `cloud USD budget exceeded ($${spentUsd.toFixed(4)} >= $${maxCostUsd.toFixed(4)})`,
          budgetExceeded: true,
        };
      }
      const t0 = Date.now();
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            max_tokens: maxTokens,
            temperature,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          return {
            text: '',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            wallMs: Date.now() - t0,
            costUsd: 0,
            model,
            error: `cloud HTTP ${res.status}`,
          };
        }
        const json = await res.json();
        const text = stripThinkingBlocks(
          json && json.choices && json.choices[0] && json.choices[0].message
            ? json.choices[0].message.content
            : ''
        );
        const usage = json.usage || {};
        const promptTokens = Number(usage.prompt_tokens || estInput);
        const completionTokens = Number(usage.completion_tokens || approxTokens(text));
        const totalTokens = Number(usage.total_tokens || promptTokens + completionTokens);
        const costUsd = (promptTokens / 1000) * costPer1kInputUsd + (completionTokens / 1000) * costPer1kOutputUsd;
        spentTokens += totalTokens;
        spentUsd += costUsd;
        return {
          text,
          promptTokens,
          completionTokens,
          totalTokens,
          wallMs: Date.now() - t0,
          costUsd: Number(costUsd.toFixed(6)),
          model: json.model || model,
          error: text ? null : 'empty completion from cloud model',
        };
      } catch (e) {
        return {
          text: '',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallMs: Date.now() - t0,
          costUsd: 0,
          model,
          error: `cloud request failed: ${e.message}`,
        };
      }
    },
  };
}

module.exports = {
  checkPcFree,
  approxTokens,
  stripThinkingBlocks,
  createMockExecutor,
  createLocalExecutor,
  createCloudExecutor,
};
