import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Db } from 'mongodb';
import { runShoppingAgent } from '@/lib/agent/agent';
import type { AgentEvent } from '@/lib/agent/events';
import { createSession, getSession } from '@/lib/db/sessions.repository';
import type { AgentRunDocument } from '@/lib/shared/types';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, scriptedModel, textTurn } from '../helpers/fake-models';

/**
 * The test database, counting how many steps had to wait for an earlier one. Steps started
 * together count once, whatever the computer's speed.
 */
function countingDb(options: { before?: (collection: string, method: string) => Promise<void> } = {}) {
  const { db: fixture, tables } = fixtureDb([]);
  let finished = 0;
  const step = async <T>(collection: string, method: string, work: () => Promise<T>): Promise<T> => {
    const round = finished + 1;
    await delay(1);
    await options.before?.(collection, method);
    const result = await work();
    finished = Math.max(finished, round);
    return result;
  };
  const db = {
    collection(name: string) {
      const real = fixture.collection(name) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const counted = Object.fromEntries(['findOne', 'findOneAndUpdate', 'updateOne', 'insertOne', 'countDocuments']
        .map(method => [method, (...args: unknown[]) => step(name, method, () => real[method]!(...args))]));
      return {
        ...real, ...counted,
        find: (...args: unknown[]) => {
          const cursor = real.find!(...args) as unknown as { toArray: () => Promise<unknown[]> };
          const toArray = cursor.toArray.bind(cursor);
          return Object.assign(cursor, { toArray: () => step(name, 'find', toArray) });
        }
      };
    }
  } as unknown as Db;
  return { db, tables, rounds: () => finished };
}

test('the database steps around the model call run together', async () => {
  const { db, tables, rounds } = countingDb();
  const { session } = await createSession(db);
  const start = rounds();
  let beforeModel = 0;
  let afterModel = 0;
  const model = scriptedModel([() => {
    beforeModel = rounds() - start;
    afterModel = rounds();
    return textTurn('What would you like to buy?');
  }]);
  const events: AgentEvent[] = [];
  let whenAnswered = 0;
  await runShoppingAgent({
    db, sessionId: session._id, message: 'hello', model, matcher: { callModel: createFakeMatcher().callModel, model: 'fake' },
    signal: new AbortController().signal,
    emit: event => { events.push(event); if (event.type === 'agent.completed') whenAnswered = rounds(); }
  });
  assert.equal(beforeModel, 3, 'read the session, lock it, then load and save everything else at once');
  assert.equal(whenAnswered - afterModel, 2, 'read the cart, then save the answer, the question state and the run at once');
  assert.deepEqual([events[0]?.type, events.at(-1)?.type], ['agent.started', 'agent.completed']);

  const saved = await getSession(db, session._id);
  assert.deepEqual(saved?.messages.map(message => message.role), ['user', 'assistant']);
  assert.equal(saved?.activeRun, null, 'the lock is released');
  assert.equal((tables.get('agent_runs') as unknown as AgentRunDocument[])[0]?.status, 'completed');
});

test('a step that fails while others are still saving ends the run once, as failed', async () => {
  const { db, tables } = countingDb({
    before: async (collection, method) => {
      if (collection === 'stores') throw new Error('stores are unavailable');
      // The run is recorded last: its final status must not be written before it.
      if (collection === 'agent_runs' && method === 'insertOne') await delay(40);
    }
  });
  const { session } = await createSession(db);
  const events: AgentEvent[] = [];
  const model = scriptedModel([]);
  const result = await runShoppingAgent({
    db, sessionId: session._id, message: 'hello', model, matcher: { callModel: null, model: 'fake' },
    signal: new AbortController().signal, emit: event => events.push(event)
  });
  assert.equal(result.status, 'failed');
  assert.equal(model.requests.length, 0);
  assert.deepEqual(events.map(event => event.type), ['agent.failed']);
  const runs = tables.get('agent_runs') as unknown as AgentRunDocument[];
  assert.deepEqual(runs.map(run => run.status), ['failed']);
  const saved = await getSession(db, session._id);
  assert.deepEqual(saved?.messages.map(message => [message.role, message.kind]), [['user', 'text'], ['assistant', 'error']]);
  assert.equal(saved?.activeRun, null, 'the lock is released');
});
