// Tools about other sessions on this runner: starting them, giving them prompts, reading
// what came of it. A session reaches the sessions of its own project.
import { z } from 'zod';

import { clampEffortLevel, type EffortLevel } from '@nimbalyst/runtime/ai/server/effortLevels';
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import type { Ask, AskAnswer } from '@nimbalyst/runner/protocol';

import { PROMPT_TYPES } from '../childReports.ts';
import { agentPrompt, type Children } from '../children.ts';
import type { SessionState } from '../db.ts';
import { firstPrompt, lastSaid, lastTurn, shortened } from '../digest.ts';
import type { Journal } from '../journal.ts';
import type { Turns } from '../turns.ts';
import { sessionMeta } from './ownTools.ts';
import { hostTool, json, type HostTool } from './toolKit.ts';

const FULL_RESPONSE_CHARS = 50_000;
const PREVIEW_CHARS = 500;
const MESSAGE_CHARS = 2000;

export interface SessionToolDeps {
  journal: Journal;
  turns: Pick<Turns, 'prompt' | 'stop' | 'asks'>;
  children: Pick<Children, 'spawn' | 'of' | 'collect'>;
}

const sessionId = z.string().describe('The session ID.');

export function sessionTools(callerId: string, { journal, turns, children }: SessionToolDeps): HostTool[] {
  const { db } = journal;

  const other = (id: string): SessionState => {
    const state = db.session(id);
    if (!state || state.projectPath !== db.session(callerId)?.projectPath) {
      throw new Error(`Session ${id} not found on this runner. Sessions on the user's computer or on another runner are out of reach here.`);
    }
    return state;
  };

  const status = (state: SessionState): string => {
    if (state.status !== 'idle') return state.status === 'waiting' ? 'waiting_for_input' : 'running';
    const outcome = db.lastEnd(state.sessionId)?.outcome;
    return outcome === 'failed' || outcome === 'usage_limit' ? 'error' : outcome === 'stopped' ? 'interrupted' : 'idle';
  };

  const overview = (state: SessionState) => ({
    sessionId: state.sessionId,
    title: state.title || 'Untitled Session',
    model: state.model,
    status: status(state),
    lastActivity: db.lastActivity(state.sessionId),
    createdBySessionId: state.origin?.createdBy ?? null,
    ...(state.origin ? { branch: `nimbalyst/${state.origin.branch}` } : {}),
  });

  const pendingPrompt = (state: SessionState) => {
    const ask = state.asks[0];
    return ask ? { promptId: ask.askId, promptType: PROMPT_TYPES[ask.kind], content: ask.data } : null;
  };

  const result = (state: SessionState, full: boolean) => {
    const messages = lastSaid(db, state.sessionId);
    const last = messages.findLast(({ by }) => by === 'agent')?.text;
    const end = db.lastEnd(state.sessionId);
    return {
      ...overview(state),
      originalPrompt: firstPrompt(db, state.sessionId),
      lastResponse: last ? shortened(last, PREVIEW_CHARS) : null,
      ...(full ? { fullResponse: shortened(lastTurn(messages) ?? '', FULL_RESPONSE_CHARS) || null } : {}),
      recentMessages: messages.slice(-3).map(({ by, text }) => ({ direction: by === 'user' ? 'input' : 'output', text: shortened(text, MESSAGE_CHARS) })),
      pendingPrompt: pendingPrompt(state),
      errorMessage: end?.error ?? null,
    };
  };

  return [
    hostTool(callerId, 'spawn_session',
      `Start another session from this one, on this runner. It has a VM and a checkout of its own, on a branch of its own that starts at the commit your checkout is at: uncommitted changes do not travel. Choose the setup from what the user asked for:
- Workers for one task you are coordinating: omit isolated and besideCaller so that it nests under you in the session tree, set reporting "final", and say in the brief what it has to return and commit.
- Unrelated work: isolated=true and reporting "none". It is an independent top-level session; do not wait for it or check on it.
- The same work continued in a fresh session (context is too long, or a handoff to a successor): besideCaller=true and reporting "none".
Reporting defaults to "none" (fire and forget).`,
      {
        prompt: z.string().min(1).describe('Self-contained brief for the new session: the task, relevant file paths and decisions already made. It can call get_session_summary with your session id to read more.'),
        title: z.string().optional().describe('Optional short title for the new session.'),
        isolated: z.boolean().optional().describe('Default false. True for work unrelated to your current task: a top-level session. Requires reporting "none".'),
        besideCaller: z.boolean().optional().describe('Default false. True when you hand this same work to a successor: it is placed beside you instead of under you.'),
        model: z.string().optional().describe("Optional Claude model by id or name, e.g. 'claude-code:sonnet' or 'haiku'. Omit it to use yours. A name that fits none or several is answered with the ones there are."),
        reporting: z.enum(['none', 'final', 'messages']).optional().describe('How the new session reports back to you. "none" (default): not at all. "final": you get an update as a new prompt when it ends its turn, waits for an answer or fails, and its commits are then in your checkout. "messages": as final, with reports of material changes on the way.'),
        effortLevel: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional().describe('Optional reasoning effort. Omit it to use yours. Lower for mechanical work, higher for hard reasoning.'),
      },
      async ({ prompt, title, isolated = false, besideCaller = false, model, reporting = 'none', effortLevel }) => {
        if (isolated && reporting !== 'none') throw new Error(`isolated cannot be combined with reporting "${reporting}": to get this worker's result back, omit isolated so that it nests under you.`);
        const caller = db.session(callerId)!;
        const chosen = model ? await claudeModel(model) : caller.model;
        const effort = effortLevel ?? caller.effortLevel;
        const { child, uncommitted } = await children.spawn(callerId, {
          prompt, model: chosen, reporting, place: isolated ? 'top' : besideCaller ? 'beside' : 'under',
          ...(title ? { title } : {}), ...(effort ? { effortLevel: clampEffortLevel(effort as EffortLevel, chosen) } : {}),
        });
        return json({
          ...overview(child), reporting, startsAt: child.origin!.baseSha,
          ...(uncommitted > 0 ? { warning: `${uncommitted} files of your checkout are not committed, so the new session does not have them.` } : {}),
        });
      }),

    hostTool(callerId, 'list_spawned_sessions', 'List all sessions that you started on this runner, with their status and a short summary.', {},
      () => json(children.of(callerId).map((state) => result(state, false)))),

    hostTool(callerId, 'get_session_status', 'Get the current status of a session on this runner: its last activity, whether it waits for input, and how many prompts it has waiting.', { sessionId },
      ({ sessionId: id }) => {
        const state = other(id);
        return json({ ...overview(state), waitingForInput: state.status === 'waiting', queuedPrompts: state.queue.length });
      }),

    hostTool(callerId, 'get_session_result', "Get the current or final result of a session on this runner: its last response, recent messages and the prompt it waits with. The commits of a session you started are in your checkout as the branch it names, as of its last update to you.",
      { sessionId, includeFullResponse: z.boolean().optional().describe('Include the full text of its last turn (capped at 50,000 characters). Defaults to true; false when you look at many sessions.') },
      async ({ sessionId: id, includeFullResponse = true }) => {
        const state = other(id);
        const problems = await children.collect(callerId);
        return json({ ...result(state, includeFullResponse), ...(problems.length > 0 ? { problems } : {}) });
      }),

    hostTool(callerId, 'get_session_summary', 'Read what happened in a session on this runner: its prompts and the last response. Without an id, your own.', { sessionId: sessionId.optional() },
      ({ sessionId: id = callerId }) => {
        const state = other(id);
        const { name, tags, phase } = sessionMeta(journal, id);
        const messages = lastSaid(db, id);
        const prompts = messages.filter(({ by }) => by === 'user');
        const last = messages.findLast(({ by }) => by === 'agent');
        const pending = pendingPrompt(state);
        return [
          `Session: "${name ?? 'Untitled'}" (${id})`,
          `Model: ${state.model} | Status: ${status(state)}`,
          ...(phase ? [`Phase: ${phase}`] : []),
          ...(tags.length > 0 ? [`Tags: ${tags.map((tag) => `#${tag}`).join(', ')}`] : []),
          '',
          ...(prompts.length > 0 ? [`User prompts (${prompts.length}):`, ...prompts.map(({ text }, i) => `${i + 1}. "${shortened(text, MESSAGE_CHARS)}"`)] : ['No user prompts found.']),
          ...(last ? ['', 'Last agent response:', `"${shortened(last.text, MESSAGE_CHARS)}"`] : []),
          ...(pending ? ['', `It waits for an answer: ${JSON.stringify(pending)}`] : []),
        ].join('\n');
      }),

    hostTool(callerId, 'send_prompt',
      'Queue a follow-up prompt for a session. An idle session on this runner starts with it at once, a busy one reads it after its turn. A session elsewhere, on the user\'s computer or another runner, gets it once the user\'s computer is connected, which can be hours from now. Do not message the session that started you unless it asked for reports or explicitly requested an action on your return.',
      {
        sessionId,
        prompt: z.string().min(1).describe('The follow-up prompt to send.'),
        messageKind: z.enum(['instruction', 'report', 'status', 'question', 'error']).optional().describe('Defaults to instruction. Never label a request to change work as a report.'),
        interrupt: z.boolean().optional().describe("If true, stop the session's current turn and go on with its queue at once. The interrupted turn's work is lost, so use this only when the new prompt makes that one obsolete. Ignored for a session that waits for an answer (use respond_to_prompt)."),
      },
      ({ sessionId: id, prompt, messageKind = 'instruction', interrupt = false }) => {
        if (id === callerId) throw new Error('This is your own session.');
        if (!db.session(id)) {
          journal.write(callerId, [{ kind: 'desktop', task: { do: 'prompt', sessionId: id, text: prompt.trim(), messageKind } }]);
          return json({ sessionId: id, delivery: "This runner does not have that session. The prompt is delivered once the user's computer is connected; if the session does not exist there, the user is told.", interrupted: false });
        }
        const { status: before } = other(id);
        const queued = agentPrompt(callerId, prompt, messageKind);
        const stops = interrupt && before === 'running';
        db.transaction(() => {
          turns.prompt(id, queued);
          if (stops) turns.stop(id, true);
        });
        return json({ sessionId: id, queuedPromptId: queued.promptId, statusBeforeQueue: before === 'waiting' ? 'waiting_for_input' : before, interrupted: stops });
      }),

    hostTool(callerId, 'respond_to_prompt', "Answer another session's interactive prompt: a question, a form, a plan to approve or a tool permission. Its update or get_session_result names the prompt.",
      {
        sessionId,
        promptId: z.string().describe('The interactive prompt ID.'),
        promptType: z.enum(Object.values(PROMPT_TYPES) as [string, ...string[]]).describe('The kind of prompt being answered.'),
        response: z.record(z.string(), z.unknown()).describe('Question and form: { answers }. Plan: { approved, feedback? }. Permission: { decision: "allow" | "deny", scope: "once" | "session" }.'),
      },
      ({ sessionId: id, promptId, promptType, response }) => {
        if (id === callerId) throw new Error('This is your own session: only the user answers it.');
        const ask = other(id).asks.find(({ askId }) => askId === promptId);
        if (!ask) throw new Error(`Session ${id} has no open prompt ${promptId}; it may have been answered.`);
        if (PROMPT_TYPES[ask.kind] !== promptType) throw new Error(`Prompt ${promptId} is a ${PROMPT_TYPES[ask.kind]}.`);
        db.transaction(() => turns.asks.answer(id, promptId, answerOf(ask.kind, response)));
        return json({ sessionId: id, promptId, promptType, success: true });
      }),
  ];
}

function answerOf(kind: Ask['kind'], response: Record<string, unknown>): AskAnswer {
  switch (kind) {
    case 'question':
    case 'form':
      if (typeof response.answers !== 'object' || response.answers === null) throw new Error('response needs "answers", an object.');
      return { kind, answers: response.answers } as AskAnswer;
    case 'plan':
      if (typeof response.approved !== 'boolean') throw new Error('response needs "approved": true or false.');
      return { kind, approved: response.approved, ...(typeof response.feedback === 'string' ? { feedback: response.feedback } : {}) };
    case 'permission':
      if (response.decision !== 'allow' && response.decision !== 'deny') throw new Error('response needs "decision": "allow" or "deny".');
      return { kind, decision: response.decision, scope: response.scope === 'session' ? 'session' : 'once' };
  }
}

/** The model an agent named, by id or by the words of its name. */
async function claudeModel(requested: string): Promise<string> {
  const wanted = requested.trim().toLowerCase();
  if (wanted.startsWith('claude-code:')) return wanted;
  const models = await ClaudeCodeProvider.getModels();
  const words = wanted.split(/[^a-z0-9.]+/).filter(Boolean);
  const exact = models.filter(({ id }) => id === `claude-code:${wanted}`);
  const fitting = exact.length > 0 ? exact : models.filter(({ id, name }) => words.length > 0 && words.every((word) => `${id} ${name}`.toLowerCase().includes(word)));
  if (fitting.length === 1) return fitting[0].id;
  const listed = (fitting.length > 0 ? fitting : models).map(({ id, name }) => `${id} (${name})`).join(', ');
  throw new Error(`"${requested}" ${fitting.length > 0 ? 'fits several models' : 'is no model of a runner session, which runs Claude'}. Pass one of these ids: ${listed}`);
}
