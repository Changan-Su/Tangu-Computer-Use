/** Safe diagnostics for model-produced Computer Use actions.
 *
 * This module deliberately does not repair or replay an action. A format error
 * means no input was sent and the only safe recovery is a fresh observation
 * followed by a new plan.
 */
export type ActionFormatCode =
  | 'missing_state_id'
  | 'wrong_action_shape'
  | 'unsupported_action'
  | 'coordinate_out_of_range'
  | 'multiple_actions'
  | 'incomplete_stream'

const ACTIONS = new Set(['press', 'click', 'setText', 'typeText', 'keypress', 'scroll', 'drag', 'moveMouse'])

export class ActionFormatError extends Error {
  readonly code: ActionFormatCode
  readonly safeToRetry = true
  constructor(code: ActionFormatCode, detail: string) {
    super(`CU_ACTION_FORMAT_ERROR:${code} ${detail} No input was sent. Observe the current window again and send one complete action with the fresh stateId. Do not replay this action blindly.`)
    this.name = 'ActionFormatError'
    this.code = code
  }
}

export function isActionFormatError(error: unknown): error is ActionFormatError {
  return error instanceof ActionFormatError || (error instanceof Error && /^CU_ACTION_FORMAT_ERROR:/.test(error.message))
}

export function classifyActArgs(raw: unknown): { code: ActionFormatCode; detail: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { code: 'wrong_action_shape', detail: 'act_ui arguments must be an object.' }
  const args = raw as Record<string, unknown>
  if (typeof args.stateId !== 'string' || !args.stateId.trim()) {
    return { code: 'missing_state_id', detail: 'act_ui requires the stateId that owns the screenshot or accessibility refs.' }
  }
  if (args.complete === false || args.incomplete === true || args.streaming === true) {
    return { code: 'incomplete_stream', detail: 'The action was marked incomplete or still streaming.' }
  }
  if (!Array.isArray(args.actions)) return { code: 'wrong_action_shape', detail: 'act_ui requires actions as an array of complete action objects.' }
  if (args.actions.length === 0) return { code: 'wrong_action_shape', detail: 'act_ui.actions must contain at least one action.' }
  if (args.actions.length > 20) return { code: 'multiple_actions', detail: 'A single act_ui call may contain at most 20 actions.' }
  for (const action of args.actions) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) return { code: 'wrong_action_shape', detail: 'Every actions entry must be an object.' }
    const a = action as Record<string, unknown>
    if (typeof a.action !== 'string' || !a.action) return { code: 'wrong_action_shape', detail: 'Every action object needs one action name.' }
    if (!ACTIONS.has(a.action)) return { code: 'unsupported_action', detail: `The action '${a.action}' is not supported.` }
    const hasX = a.x !== undefined
    const hasY = a.y !== undefined
    if (hasX !== hasY || (hasX && (!Number.isFinite(a.x) || !Number.isFinite(a.y) || Number(a.x) < 0 || Number(a.y) < 0))) {
      return { code: 'coordinate_out_of_range', detail: `${a.action} coordinates must be finite, non-negative x and y values.` }
    }
  }
  return undefined
}

export function throwActionFormat(code: ActionFormatCode, detail: string): never {
  throw new ActionFormatError(code, detail)
}
