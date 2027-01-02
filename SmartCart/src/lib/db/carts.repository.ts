import type { Db, UpdateFilter } from 'mongodb';
import { productIdentityConflict } from '@engine/smartcart-requirement-evidence.mjs';
import { comparedStoreKeys } from '@/lib/catalog/production-stores';
import { israelTime } from '@/lib/catalog/store-deals';
import { collections } from '@/lib/db/mongodb';
import { isCalculationFresh } from '@/lib/shopping/optimizer';
import { partialBasketsIn } from '@/lib/shopping/validation';
import { newId, SESSION_TTL_MS } from '@/lib/db/sessions.repository';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/shared/errors';
import { DEFAULT_SHOPPING_MODE, SPLIT_STORE_KEY, supportedMode, type Cart, type CartSnapshot, type RemovedCartItem } from '@/lib/shared/types';

/** How many earlier carts undo can go back through, and how many removed products are listed. */
export const CART_HISTORY_LIMIT = 15;
export const REMOVED_ITEMS_LIMIT = 20;

/** Only the newest undo step is needed to run the app; the older ones stay in the database until they are undone. */
const NEWEST_STEP = { history: { $slice: -1 } } as const;

/**
 * The price calculation is most of a cart's size, and saving a change needs none of it. What this
 * leaves of the calculation still tells which one is stored.
 */
const WITHOUT_PRICES = {
  ...NEWEST_STEP,
  'calculation.result': 0, 'calculation.split': 0, 'calculation.otherSplit': 0, 'calculation.splitChoices': 0,
  'calculation.verification': 0, 'calculation.itemDiagnostics': 0, 'calculation.itemIds': 0, 'calculation.priceLists': 0,
  'calculation.confirmedStock': 0
} as const;

function emptyCart(sessionId: string, now: Date, storeKeys: Cart['storeKeys'] = null): Cart {
  return {
    _id: newId('cart'),
    sessionId,
    revision: 0,
    itemsVersion: 0,
    mode: DEFAULT_SHOPPING_MODE,
    budget: null,
    items: [],
    recipePlans: [],
    selectedStoreKey: null,
    storeKeys,
    calculation: null,
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS)
  };
}

/** The store the customer buys in, as long as it is one of the compared stores. */
function activeSelection({ selectedStoreKey: key, storeKeys }: Pick<Cart, 'selectedStoreKey' | 'storeKeys'>): string | null {
  const compared = comparedStoreKeys({ storeKeys });
  return key && key !== SPLIT_STORE_KEY && compared && !compared.includes(key) ? null : key;
}

/** A cart saved in a removed mode moves to the default; its prices followed the old mode, so they are recalculated. */
function withSupportedMode(cart: Cart): Cart {
  const mode = supportedMode(cart.mode);
  return mode === cart.mode ? cart : { ...cart, mode, calculation: null };
}

async function checkCatalogAvailability(db: Db, cart: Cart): Promise<Cart> {
  cart = withSupportedMode(cart);
  const selectedStoreKey = activeSelection(cart);
  if (selectedStoreKey !== cart.selectedStoreKey) cart = { ...cart, selectedStoreKey };
  const calculation = cart.calculation;
  if (!calculation) return cart;
  if (!isCalculationFresh(cart)) return { ...cart, calculation: null };
  const baskets = [...calculation.result.storeComparisons.flatMap(store => [store.cheapest, store.preferencesFirst]),
    ...partialBasketsIn(calculation.result), ...(calculation.split?.stores ?? [])];
  const items = new Map(cart.items.map(item => [item.id, item]));
  const lines = baskets.flatMap(basket => basket.items);
  const now = israelTime(new Date());
  if (lines.some(line => line.products.some(product => (product.saleEndsAt && product.saleEndsAt < now) ||
    productIdentityConflict(items.get(calculation.itemIds[line.itemIndex]!), { name: product.productName })))) {
    return { ...cart, calculation: null };
  }
  const ids = [...new Set(lines.flatMap(line => line.products.map(product => product.productId)))];
  if (!ids.length) return cart;
  const gone = await collections.products(db).findOne({ _id: { $in: ids }, $or: [{ 'catalog.inactive': true }, { 'catalog.held': true }] }, { projection: { _id: 1 } });
  return gone ? { ...cart, calculation: null } : cart;
}

export async function getCart(db: Db, sessionId: string): Promise<Cart | null> {
  const cart = await collections.carts(db).findOne({ sessionId }, { projection: NEWEST_STEP });
  return cart && checkCatalogAvailability(db, cart);
}

/** Idempotently create the session's single cart, comparing `storeKeys` when it is new. */
export async function getOrCreateCart(db: Db, sessionId: string, storeKeys?: Cart['storeKeys']): Promise<Cart> {
  const { _id, ...fields } = emptyCart(sessionId, new Date(), storeKeys);
  const cart = await collections.carts(db).findOneAndUpdate(
    { sessionId },
    { $setOnInsert: { _id, ...fields } },
    { upsert: true, returnDocument: 'after', projection: NEWEST_STEP }
  );
  if (!cart) throw new NotFoundError('The cart could not be created.');
  return checkCatalogAvailability(db, cart);
}

type MutableCartFields = Pick<Cart,
  'items' | 'itemsVersion' | 'mode' | 'budget' | 'recipePlans' | 'selectedStoreKey' | 'storeKeys' | 'calculation'>;

function snapshotOf(cart: MutableCartFields, at: Date, group?: string): CartSnapshot {
  const { calculation: _calculation, ...fields } = cart;
  return { ...fields, storeKeys: fields.storeKeys ?? null, at, ...(group ? { group } : {}) };
}

/** What the customer chose: everything but the prices, which only follow from it. */
const contentKey = (cart: MutableCartFields) => JSON.stringify(snapshotOf(cart, new Date(0)));

/** Products the change took out join the removed list; products that came back leave it. */
function nextRemovedItems(previous: Cart, items: Cart['items'], at: Date): RemovedCartItem[] {
  const kept = new Set(items.map(item => item.id));
  const removed = previous.items.flatMap((item, position) => kept.has(item.id) ? [] : [{ item, removedAt: at, position }]);
  const removedIds = new Set(removed.map(entry => entry.item.id));
  return [...(previous.removedItems ?? []).filter(entry => !kept.has(entry.item.id) && !removedIds.has(entry.item.id)), ...removed]
    .slice(-REMOVED_ITEMS_LIMIT);
}

const sameContent = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Whether the database already holds this calculation. A calculation never changes after it was made. */
function sameCalculation(stored: Cart['calculation'], next: Cart['calculation']): boolean {
  return Boolean(stored && next) && stored!.itemsVersion === next!.itemsVersion && stored!.mode === next!.mode &&
    new Date(stored!.calculatedAt).getTime() === new Date(next!.calculatedAt).getTime();
}

/** The cart at this revision: the one the caller just loaded, or else read again without its prices. */
async function cartAt(db: Db, sessionId: string, revision: number, loaded?: Cart): Promise<Cart> {
  if (loaded?.sessionId === sessionId && loaded.revision === revision) return loaded;
  const cart = await collections.carts(db).findOne({ sessionId, revision }, { projection: WITHOUT_PRICES });
  if (!cart) throw new ConflictError();
  return cart;
}

/**
 * Optimistic concurrency: the write succeeds only if the stored revision still equals
 * expectedRevision. Every successful write increments the revision.
 */
async function writeRevision(db: Db, sessionId: string, expectedRevision: number, now: Date, fields: Partial<Cart>,
  calculation: Cart['calculation'], change: Pick<UpdateFilter<Cart>, '$push' | '$pop'> = {}): Promise<Cart> {
  const saved = await collections.carts(db).findOneAndUpdate(
    { sessionId, revision: expectedRevision },
    { ...change, $set: { ...fields, updatedAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS) }, $inc: { revision: 1 } },
    // The caller has the calculation already, so it is not downloaded again.
    { returnDocument: 'after', projection: { ...NEWEST_STEP, calculation: 0 } }
  );
  if (!saved) throw new ConflictError();
  return { ...saved, calculation };
}

/**
 * Save the cart as a new revision, sending only the parts that changed. `loaded` is the cart the
 * change was made on, when the caller has it: it saves reading the cart again.
 * A change to what the cart holds (not just its prices) keeps the previous cart for undo, once per
 * `group` (a chat request can save several times; undo takes the whole request back).
 */
export async function saveCart(db: Db, sessionId: string, expectedRevision: number, fields: MutableCartFields,
  options: { group?: string; loaded?: Cart } = {}): Promise<Cart> {
  const now = new Date();
  const previous = await cartAt(db, sessionId, expectedRevision, options.loaded);
  const { items, recipePlans, calculation, ...choices } = fields;
  const changed = contentKey(mutableFields(withSupportedMode(previous))) !== contentKey(fields);
  const sameGroup = Boolean(options.group) && previous.history?.at(-1)?.group === options.group;
  return writeRevision(db, sessionId, expectedRevision, now, {
    ...choices,
    selectedStoreKey: activeSelection(choices),
    ...(sameContent(previous.items, items) ? {} : { items, removedItems: nextRemovedItems(previous, items, now) }),
    ...(sameContent(previous.recipePlans, recipePlans) ? {} : { recipePlans }),
    ...(sameCalculation(previous.calculation, calculation) ? {} : { calculation })
  }, calculation, changed && !sameGroup
    ? { $push: { history: { $each: [snapshotOf(mutableFields(previous), now, options.group)], $slice: -CART_HISTORY_LIMIT } } }
    : {});
}

/** Put the cart back as it was before its last change. Prices are recalculated afterwards. */
export async function undoCart(db: Db, sessionId: string, expectedRevision: number, loaded?: Cart): Promise<Cart> {
  const current = await cartAt(db, sessionId, expectedRevision, loaded);
  const snapshot = current.history?.at(-1);
  if (!snapshot) throw new ValidationError('There is nothing to undo.');
  const { at: _at, group: _group, ...fields } = snapshot;
  const restored = new Set(fields.items.map(item => item.id));
  return writeRevision(db, sessionId, expectedRevision, new Date(), {
    ...fields,
    mode: supportedMode(fields.mode),
    selectedStoreKey: activeSelection(fields),
    // Steps saved before stores could be chosen used the default ones.
    storeKeys: fields.storeKeys ?? null,
    // A new version, so no older calculation can look current.
    itemsVersion: current.itemsVersion + 1,
    calculation: null,
    removedItems: (current.removedItems ?? []).filter(entry => !restored.has(entry.item.id))
  }, null, { $pop: { history: 1 } });
}

/** Put a removed product back into the cart as it was, in the place it had. */
export async function restoreRemovedItem(db: Db, sessionId: string, expectedRevision: number, itemId: string, loaded?: Cart): Promise<Cart> {
  const current = await cartAt(db, sessionId, expectedRevision, loaded);
  const entry = current.removedItems?.find(removed => removed.item.id === itemId);
  if (!entry) throw new ValidationError('That product is no longer in the removed list.');
  if (current.items.some(item => item.id === itemId)) throw new ValidationError('That product is already in the cart.');
  const { origin } = entry.item;
  // A recipe line whose plan is gone comes back as a plain product.
  const keepsPlan = origin.type !== 'RECIPE' || current.recipePlans.some(plan => plan.id === origin.recipePlanId);
  const item = keepsPlan ? entry.item : { ...entry.item, origin: { type: 'DIRECT' as const } };
  return saveCart(db, sessionId, expectedRevision, {
    ...mutableFields(withSupportedMode(current)), items: current.items.toSpliced(entry.position ?? current.items.length, 0, item), itemsVersion: current.itemsVersion + 1, calculation: null
  }, { loaded: current });
}

export function mutableFields(cart: Cart): MutableCartFields {
  const { items, itemsVersion, mode, budget, recipePlans, selectedStoreKey, storeKeys = null, calculation } = cart;
  return { items, itemsVersion, mode, budget, recipePlans, selectedStoreKey, storeKeys, calculation };
}
