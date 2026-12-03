import { createHash, randomBytes } from 'node:crypto';
import type { Db } from 'mongodb';
import type { z } from 'zod';
import type { CreateToppingPollArgsSchema } from '@/lib/agent/schemas';
import { collections } from '@/lib/db/mongodb';
import type { Language } from '@/lib/i18n/language';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/shared/errors';
import { TOPPING_POLL_TOKEN, type ToppingPollView } from '@/lib/shared/topping-poll';

export type ToppingPollPlan = z.infer<typeof CreateToppingPollArgsSchema>;
const MAX_VOTERS = 50;
const LIFETIME_MS = 7 * 24 * 60 * 60 * 1_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export interface ToppingPollDocument extends Omit<ToppingPollPlan, 'toppings'> {
  _id: string;
  ownerId: string;
  language: Language;
  toppings: Array<ToppingPollPlan['toppings'][number] & { id: string }>;
  votes: Record<string, string>;
  closedAt: Date | null;
  expiresAt: Date;
}

function activePoll(token: string) {
  if (!TOPPING_POLL_TOKEN.test(token)) throw new NotFoundError('Group link unavailable.');
  return { _id: digest(token), expiresAt: { $gt: new Date() } };
}

export async function createToppingPoll(db: Db, ownerId: string, language: Language, plan: ToppingPollPlan): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  await collections.toppingPolls(db).insertOne({
    ...plan, _id: digest(token), ownerId, language,
    toppings: plan.toppings.map((ingredient, index) => ({ ...ingredient, id: String(index + 1) })),
    votes: {}, closedAt: null, expiresAt: new Date(Date.now() + LIFETIME_MS)
  });
  return token;
}

export async function getToppingPoll(db: Db, token: string) {
  const poll = await collections.toppingPolls(db).findOne(activePoll(token));
  if (!poll) throw new NotFoundError('Group link unavailable.');
  return poll;
}

export function toppingPollView(poll: ToppingPollDocument, ownerId?: string, guestId?: string): ToppingPollView {
  const votes = Object.values(poll.votes);
  return {
    title: poll.title, language: poll.language, voters: votes.length, closed: Boolean(poll.closedAt), isHost: poll.ownerId === ownerId,
    choice: guestId ? poll.votes[digest(guestId)] ?? null : null,
    toppings: poll.toppings.map(({ id, name }) => ({ id, name, votes: votes.filter(vote => vote === id).length }))
  };
}

export async function voteForTopping(db: Db, token: string, guestId: string, choice: string) {
  const key = `votes.${digest(guestId)}`;
  const updated = await collections.toppingPolls(db).findOneAndUpdate({
    ...activePoll(token), closedAt: null, 'toppings.id': choice,
    $or: [{ [key]: { $exists: true } }, { $expr: { $lt: [{ $size: { $objectToArray: '$votes' } }, MAX_VOTERS] } }]
  }, { $set: { [key]: choice } }, { returnDocument: 'after' });
  if (updated) return updated;
  const poll = await getToppingPoll(db, token);
  if (poll.closedAt) throw new ConflictError('Voting has closed.');
  if (!poll.toppings.some(topping => topping.id === choice)) throw new ValidationError('Choose a topping listed in this group.');
  throw new ConflictError('This group is full.');
}

/** Freeze the selection snapshot before building the host's cart. Retrying reads the same votes. */
export async function closeToppingPoll(db: Db, token: string, ownerId: string) {
  const closed = await collections.toppingPolls(db).findOneAndUpdate({
    ...activePoll(token), ownerId, closedAt: null,
    $expr: { $gt: [{ $size: { $objectToArray: '$votes' } }, 0] }
  }, { $set: { closedAt: new Date() } }, { returnDocument: 'after' });
  if (closed) return closed;
  const existing = await collections.toppingPolls(db).findOne({ ...activePoll(token), ownerId });
  if (!existing) throw new NotFoundError('Group link unavailable.');
  if (!existing.closedAt) throw new ValidationError('At least one guest must choose a topping.');
  return existing;
}
