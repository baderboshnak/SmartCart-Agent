import { ApiError, type CartView, type UiCartOperation } from '@/lib/client/api';
import { previewEdits, withLastPrices } from '@/lib/client/cart-preview';

// Cart edits are shown at once and saved in the background, in order. New prices follow the last
// edit: an edit never waits for the prices of an earlier one. An edit that cannot be saved is taken
// back, together with the edits made after it.

interface CartApi {
  editCart(expectedRevision: number, operation: UiCartOperation, options?: { deferPrices?: true; signal?: AbortSignal }):
    Promise<{ cart: CartView; recalculationError: string | null }>;
  getCart(): Promise<{ cart: CartView }>;
}

export interface CartState {
  /** The cart to show, with the edits that are still being saved. Null until it is loaded. */
  cart: CartView | null;
  /** The last cart that was saved together with its prices, for whatever needs a cart the server knows. */
  settled: CartView | null;
  /** An edit is being saved or its prices are on their way: the prices in `cart` can be out of date. */
  updating: boolean;
  /** Only the server knows the result of an edit that is being saved, so `cart` does not show it yet. */
  waiting: boolean;
}

export type CartProblem =
  /** The cart was changed somewhere else, so the edit was not saved. */
  | { kind: 'conflict' }
  | { kind: 'notSaved'; error: unknown }
  /** The edits are saved, but their prices could not be updated. */
  | { kind: 'noPrices'; error: unknown };

interface Edit {
  operation: UiCartOperation;
  done: (saved: boolean) => void;
  tries: number;
}

/** The server checks these against the prices of the current list. */
const NEED_PRICES: ReadonlySet<UiCartOperation['op']> = new Set(['select_store', 'mark_product_unavailable']);
/** Browsers keep only a few connections to one site, and saving the next edit needs one. */
const MAX_PRICE_REQUESTS = 2;
const MAX_TRIES = 4;

const isConflict = (error: unknown) => error instanceof ApiError && error.status === 409;
const needsPrices = (cart: CartView) => cart.status === 'NEEDS_CALCULATION';
const listChanged = (before: CartView, after: CartView) =>
  before.itemsVersion !== after.itemsVersion || before.selectedStoreKey !== after.selectedStoreKey;

export class CartEdits {
  /** Set by the app, to tell the customer what went wrong. */
  onProblem: (problem: CartProblem) => void = () => {};

  private state: CartState = { cart: null, settled: null, updating: false, waiting: false };
  private readonly listeners = new Set<() => void>();
  /** The newest cart from the server. */
  private saved: CartView | null = null;
  /** The same cart to show, with the previous prices while its own are on their way. */
  private shown: CartView | null = null;
  /** The cart before each change to the list, newest last, to show an undo at once. */
  private undoSteps: CartView[] = [];
  private queue: Edit[] = [];
  /** An edit is being saved, or the cart loaded again: nothing else may be sent. */
  private busy = false;
  private pricesWanted = false;
  private priceRequests: Array<{ revision: number; controller: AbortController }> = [];
  private paused = false;
  private onIdle: (() => void) | null = null;
  private beforePause: CartView | null = null;

  constructor(private readonly api: CartApi) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getState = () => this.state;

  /** Show an edit and save it. Resolves with whether it was saved, before its new prices arrive. */
  edit(operation: UiCartOperation): Promise<boolean> {
    if (!this.saved || this.paused) return Promise.resolve(false);
    if (operation.op === 'recalculate') {
      this.pricesWanted = true;
      this.changed();
      this.next();
      return Promise.resolve(true);
    }
    return new Promise(done => {
      this.queue.push({ operation, done, tries: 0 });
      this.changed();
      this.next();
    });
  }

  /** Show a cart that was loaded, or changed by the assistant. */
  adopt(cart: CartView) {
    if (this.saved && cart.revision < this.saved.revision) return;
    this.take(cart);
    this.changed();
  }

  /** Before the assistant works on the cart: resolves once every edit is saved. Nothing more is sent until resume(). */
  async pause() {
    this.paused = true;
    await new Promise<void>(resolve => {
      this.onIdle = resolve;
      this.next();
    });
    this.beforePause = this.shown;
  }

  resume() {
    this.paused = false;
    // Undo takes a whole request to the assistant back in one step.
    if (this.beforePause && this.saved && listChanged(this.beforePause, this.saved)) this.undoSteps = [this.beforePause];
    this.beforePause = null;
    this.next();
  }

  /** Go on with the cart of another session, instead of resume(). */
  restart(cart: CartView) {
    this.saved = this.beforePause = null;
    this.undoSteps = [];
    this.pricesWanted = false;
    this.adopt(cart);
    this.resume();
  }

  /** Send what is next in line: the edits in order, then the prices of the saved cart. */
  private next() {
    if (this.busy) return;
    const edit = this.queue[0];
    if (edit && !(NEED_PRICES.has(edit.operation.op) && needsPrices(this.saved!))) void this.save(edit);
    else if (edit || (this.pricesWanted && !this.paused)) void this.updatePrices();
    else if (this.paused) {
      for (const { controller } of this.priceRequests.splice(0)) controller.abort();
      this.onIdle?.();
    }
  }

  private async save(edit: Edit) {
    const before = this.saved!;
    const { operation } = edit;
    this.busy = true;
    try {
      const { cart } = await this.api.editCart(before.revision, operation, { deferPrices: true });
      const step = this.shown!;
      const preview = previewEdits(step, this.undoSteps, [operation]).cart;
      if (operation.op === 'undo') this.undoSteps.pop();
      else if (listChanged(before, cart)) this.undoSteps.push(step);
      this.queue.shift();
      this.saved = cart;
      this.pricesWanted = needsPrices(cart);
      this.shown = this.pricesWanted ? withLastPrices(cart, preview, 'itemId' in operation ? operation.itemId : undefined) : cart;
      edit.done(true);
    } catch (error) {
      const conflict = isConflict(error);
      if (!conflict) this.drop({ kind: 'notSaved', error });
      const latest = await this.load();
      // An edit still fits when only the prices were saved in the meantime.
      const retry = conflict && latest?.itemsVersion === before.itemsVersion && ++edit.tries < MAX_TRIES;
      if (!retry) {
        if (conflict) this.drop({ kind: 'conflict' });
        this.pricesWanted = latest !== null;
      }
      if (latest) this.take(latest);
    }
    this.busy = false;
    this.changed();
    this.next();
  }

  private async updatePrices() {
    const cart = this.saved!;
    if (this.priceRequests.some(request => request.revision === cart.revision)) return;
    if (this.priceRequests.length === MAX_PRICE_REQUESTS) this.priceRequests.shift()!.controller.abort();
    const request = { revision: cart.revision, controller: new AbortController() };
    this.priceRequests.push(request);
    let latest = cart;
    let error: unknown = null;
    try {
      const result = await this.api.editCart(cart.revision, { op: 'recalculate' }, { signal: request.controller.signal });
      latest = result.cart;
      if (result.recalculationError) error = { message: result.recalculationError };
    } catch (cause) {
      error = cause;
    }
    this.priceRequests = this.priceRequests.filter(other => other !== request);
    // The list changed while these prices were worked out, or the assistant took over.
    if (request.controller.signal.aborted || this.busy || this.saved?.revision !== cart.revision) return;
    if (isConflict(error)) {
      this.busy = true;
      latest = await this.load() ?? cart;
      this.busy = false;
    }
    // When the cart changed somewhere else in the meantime, the prices of the newest one are wanted.
    const outdated = latest.revision > cart.revision;
    this.pricesWanted = outdated;
    this.take(latest);
    if (error && !outdated) this.drop({ kind: 'noPrices', error });
    else this.changed();
    this.next();
  }

  private async load(): Promise<CartView | null> {
    return (await this.api.getCart().catch(() => null))?.cart ?? null;
  }

  private take(cart: CartView) {
    if (this.saved && listChanged(this.saved, cart)) this.undoSteps = [];
    this.pricesWanted &&= needsPrices(cart);
    this.shown = this.pricesWanted && this.shown ? withLastPrices(cart, this.shown) : cart;
    this.saved = cart;
  }

  /** Take the edits that are not saved back out of the cart, and say why. */
  private drop(problem: CartProblem) {
    for (const { done } of this.queue.splice(0)) done(false);
    this.changed();
    this.onProblem(problem);
  }

  private changed() {
    const updating = this.busy || this.queue.length > 0 || this.pricesWanted;
    if (!updating) this.shown = this.saved;
    const preview = this.shown && previewEdits(this.shown, this.undoSteps, this.queue.map(edit => edit.operation));
    this.state = {
      cart: preview?.cart ?? null, settled: updating ? this.state.settled : this.saved, updating, waiting: preview?.complete === false
    };
    for (const listener of this.listeners) listener();
  }
}
