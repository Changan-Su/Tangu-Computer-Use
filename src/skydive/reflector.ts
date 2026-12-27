// Ported from MiniSkydive (Apache-2.0), src/skydive_agent/agent/reflector.py@ea82529, changed for Forsion.
import type { ToolContext } from '@forsion/tangu-agent';
import type { SharedKVCacheMemory } from './memory.ts';

export interface ReflectionDecision {
  task_completed: boolean;
  should_continue: boolean;
  next_action_plan: string;
}

export function parseReflectionJson(raw: string): ReflectionDecision | undefined {
  try {
    const obj = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? '');
    const { task_completed, should_continue = obj.need_continue, next_action_plan = obj.next_step } = obj;
    if (typeof task_completed === 'boolean' && typeof should_continue === 'boolean' &&
      typeof next_action_plan === 'string' && !(task_completed && should_continue)) {
      return { task_completed, should_continue, next_action_plan: next_action_plan.slice(0, 240) };
    }
  } catch { /* A malformed review has no authority. */ }
}

/** Only a review ready before the next action can affect that action. */
export class PostActionReflector {
  private cut = new AbortController();
  private decision?: ReflectionDecision;

  async evaluate(ask: NonNullable<ToolContext['askModel']>, memory: SharedKVCacheMemory,
    goal: string, step: number, signal: AbortSignal) {
    const request = memory.messagesWithEphemeralUser('LOW_THINK_REFLECT',
      `Goal: ${JSON.stringify(goal)}\nCompleted step: ${step}\nVerify the last picture. Never replay input.`);
    try {
      const reply = await ask({ ...request, signal: AbortSignal.any([signal, this.cut.signal]), thinking: 'low', maxTokens: 192 });
      if (!this.cut.signal.aborted && !signal.aborted) this.decision = parseReflectionJson(reply.text);
    } catch { /* The fast loop still verifies the picture. */ }
  }

  finish() {
    this.cut.abort();
    return this.decision;
  }
}
