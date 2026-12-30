import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleSteps } from '@/lib/client/activity-steps';
import type { ActivityStep } from '@/lib/client/api';

const step = (callId: string, tool: string, status: ActivityStep['status']) => ({ callId, tool, status } as ActivityStep);
const shown = (steps: ActivityStep[], live?: boolean) => visibleSteps(steps, live).map(entry => `${entry.callId}:${entry.status}`);

test('a rejected step that was tried again is not shown as a failure', () => {
  const steps = [step('1', 'updateCart', 'error'), step('2', 'updateCart', 'ok'), step('3', 'calculatePurchaseOptions', 'ok')];
  assert.deepEqual(shown(steps), ['2:ok', '3:ok']);
});

test('the last failed step counts only once the agent has finished', () => {
  const steps = [step('1', 'updateCart', 'ok'), step('2', 'calculatePurchaseOptions', 'error')];
  assert.deepEqual(shown(steps, true), ['1:ok', '2:running']);
  assert.deepEqual(shown(steps), ['1:ok', '2:error']);
});
