import type { ActivityStep } from '@/lib/client/api';

/**
 * Steps worth showing. A rejected step that was tried again is the agent correcting itself, so only
 * the last try counts, and while the agent is still working the last step is not a failure yet.
 */
export function visibleSteps(steps: ActivityStep[], live?: boolean): ActivityStep[] {
  return steps.filter((step, index) => step.status !== 'error' || !steps.slice(index + 1).some(later => later.tool === step.tool))
    .map((step, index, shown) => live && step.status === 'error' && index === shown.length - 1
      ? { ...step, status: 'running', processed: undefined, total: undefined, message: undefined } : step);
}
