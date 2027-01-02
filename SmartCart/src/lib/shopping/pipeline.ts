import type { Db } from 'mongodb';
import type { CallModel, MatchRow } from '@engine/smartcart-matcher.mjs';
import type { QuantityPriceOptions } from '@engine/smartcart-quantity-price.mjs';
import type { CatalogRecord, EngineItem, ItemContext } from '@engine/engine-types.mjs';
import { itemFingerprint } from '@engine/smartcart-pipeline-context.mjs';
import { sha256, storeDisplayName, storeKeyOf } from '@/lib/catalog/normalize';
import { findProductsByIds } from '@/lib/db/products.repository';
import { findStoresByKeys } from '@/lib/db/stores.repository';
import { formatDuration, type TerminalTrace } from '@/lib/server/terminal-trace';
import { ConfigurationError, ValidationError } from '@/lib/shared/errors';
import type { Cart, CartCalculation, CartItem, ItemDiagnostics } from '@/lib/shared/types';
import { checkedForMode } from '@/lib/shopping/basket-mode';
import { buildEnginePlan, engineItemCore } from '@/lib/shopping/engine-items';
import { createLimiter, type Limiter } from '@/lib/shopping/limiter';
import { matchItemCandidates, prepareReading, type MatcherDeps, type MatchOutcome } from '@/lib/shopping/matching';
import { optimizeCart, optimizeSplit } from '@/lib/shopping/optimizer';
import { buildItemOptions, summarizeItemOptions } from '@/lib/shopping/quantity';
import { searchItemCandidates, searchWider, type SearchOutcome } from '@/lib/shopping/search';
import { closestProductNames, withStoreNameMatches } from '@/lib/shopping/store-name-match';
import { approvedCatalogMatches } from '@/lib/shopping/substitutions';
import { applyBasketStock, checkBasketStock } from '@/lib/shopping/basket-stock';
import { activeStoreKeys, comparedStoreKeys } from '@/lib/catalog/production-stores';

export interface PipelineProgress {
  stage: 'search' | 'match' | 'price' | 'optimize' | 'verify';
  message: string;
  itemId?: string;
  processed?: number;
  total?: number;
}

/** Most matcher model calls running at once for one cart (one agent run or cart edit). */
export const DEFAULT_MAX_CONCURRENT_MODEL_CALLS = 32;

export interface PipelineDeps {
  db: Db;
  /**
   * Product matcher. Without a model, only cached decisions can be used. The server's
   * matcher (getMatcher) also applies the server-wide limit inside this cart's own limit.
   */
  matcher: { callModel: CallModel | null; model: string };
  signal?: AbortSignal;
  onProgress?: (progress: PipelineProgress) => void;
  trace?: TerminalTrace;
  /** Most matcher model calls running at once for this cart, across all its items (default 32). */
  maxConcurrentModelCalls?: number;
}

interface ItemOutcome { search: SearchOutcome; match: MatchOutcome }

/** Put the current catalog records into what was found for the cart. Without one, a product stays as it is, or is `gone`. */
function useRecords(outcomes: ItemOutcome[], current: Map<string, CatalogRecord>, gone = false): void {
  const updated = (record: CatalogRecord) => current.get(record._id) ?? record;
  const sold = (record: CatalogRecord) => !gone || current.has(record._id);
  for (const { search, match } of outcomes) {
    search.candidates = search.candidates.filter(sold).map(updated);
    match.results.matches = match.results.matches.filter(row => sold(row.product)).map(row => ({ ...row, product: updated(row.product) }));
  }
}

/** Leave only the smallest pack sizes of each store, one pack each. */
function keepSmallestPacks(options: QuantityPriceOptions): void {
  for (const store of options.stores) {
    const eligible = store.options.filter(option => option.status === 'CALCULATED_FIXED_PACKAGES' &&
      option.packageCount === 1 && option.quantityToPurchase?.normalizedUnit === 'g');
    const smallest = Math.min(...eligible.map(option => option.quantityToPurchase!.normalizedAmount));
    store.options = eligible.filter(option => option.quantityToPurchase!.normalizedAmount === smallest);
    store.bestFixedPackage = store.options[0] ?? null;
    store.bestWeightedEstimate = null;
  }
  options.optionCount = options.stores.reduce((total, store) => total + store.options.length, 0);
}

/**
 * Deterministic shopping pipeline for one cart: MongoDB search -> matching ->
 * quantity and price -> single-store optimization -> independent verification.
 * Stage results are memoized for the lifetime of one agent run or UI request.
 */
export class CartPipeline {
  private readonly searches = new Map<string, Promise<SearchOutcome>>();
  private readonly matches = new Map<string, Promise<MatchOutcome>>();
  private readonly limit: Limiter;
  /** Gemini checking calls made so far, including those of checks still running. */
  modelCalls = 0;

  constructor(private readonly deps: PipelineDeps) {
    this.limit = createLimiter(deps.maxConcurrentModelCalls ?? DEFAULT_MAX_CONCURRENT_MODEL_CALLS);
  }

  private progress(progress: PipelineProgress) {
    this.deps.onProgress?.(progress);
  }

  /** Products for one item, in the stores the cart is compared in. */
  search(item: CartItem, storeKeys?: readonly string[]): Promise<SearchOutcome> {
    const { db, trace } = this.deps;
    const key = JSON.stringify([item.catalogProductCode, item.searchTerms, item.unavailableProductIds, storeKeys]);
    let pending = this.searches.get(key);
    if (!pending) {
      trace?.('pipeline.search.started', { itemId: item.id });
      this.progress({ stage: 'search', itemId: item.id, message: `Looking for ${item.product} in the stores` });
      pending = searchItemCandidates(db, engineItemCore(item), { storeKeys }).then(outcome => {
        if (!item.unavailableProductIds?.length) return outcome;
        const excluded = new Set(item.unavailableProductIds);
        return { ...outcome, candidates: outcome.candidates.filter(candidate => !excluded.has(candidate._id)) };
      });
      pending.then(outcome => {
        trace?.('pipeline.search.completed', {
          itemId: item.id, candidates: outcome.candidates.length, totalMatches: outcome.totalMatched,
          truncated: outcome.truncated, durationMs: outcome.durationMs
        });
        if (trace && trace.mode !== 'off') {
          trace.detail(`Search for "${item.product}": ${outcome.candidates.length} candidates in ${formatDuration(outcome.durationMs)}`, {
            searchTerms: item.searchTerms,
            stores: outcome.perStore,
            candidates: outcome.candidates.map(({ _id, name }) => ({ id: _id, name }))
          });
        }
      }, error => {
        this.searches.delete(key);
        trace?.('pipeline.search.failed', { itemId: item.id }, 'warn');
        trace?.detail(`search for "${item.product}" failed`, error, 'warn');
      });
      this.searches.set(key, pending);
    } else {
      trace?.('pipeline.search.reused', { itemId: item.id });
    }
    return pending;
  }

  /**
   * Search and check the cart's products before prices are asked for. calculate() joins this work
   * instead of starting it. Never rejects: calculate() tries a failed check again and reports it.
   */
  async prepare(cart: Cart): Promise<void> {
    this.deps.trace?.('pipeline.prepare.started', { items: cart.items.length });
    await Promise.allSettled(cart.items.map(item => this.match(item, comparedStoreKeys(cart))));
  }

  /** Gemini within this cart's own limit, or null when only saved decisions can be used. */
  private limitedModel(): CallModel | null {
    const { matcher: { callModel }, signal } = this.deps;
    return callModel && (args => this.limit.run(() => {
      this.modelCalls++;
      return callModel(args);
    }, signal));
  }

  async match(item: CartItem, storeKeys?: readonly string[]): Promise<ItemOutcome> {
    const { db, signal, trace, matcher: { model } } = this.deps;
    const core = engineItemCore(item);
    const callModel = this.limitedModel();
    // Gemini reads the request while the database is searched.
    if (callModel && !item.catalogProductCode) void prepareReading(core, { db, callModel, model, signal });
    const search = await this.search(item, storeKeys);
    if (item.catalogProductCode) {
      return { search, match: { results: approvedCatalogMatches(core, search.candidates), cachedDecisions: 0, sharedDecisions: 0, evaluated: 0, modelCalls: 0, durationMs: 0 } };
    }
    const key = `${itemFingerprint(core)}:${sha256([...search.candidates.map(candidate => candidate._id), '-', ...(item.unavailableProductIds ?? []), '-', ...(storeKeys ?? [])].join(','))}`;
    let pending = this.matches.get(key);
    if (!pending) {
      trace?.('pipeline.match.started', { itemId: item.id, candidates: search.candidates.length });
      const deps: MatcherDeps = {
        db,
        callModel: callModel ?? (async () => { throw new ConfigurationError('Product matching needs GEMINI_API_KEY on the server.'); }),
        model,
        signal,
        onProgress: ({ processed, total }) => {
          if (processed > 0) trace?.('pipeline.match.progress', { itemId: item.id, processed, total });
          this.progress({ stage: 'match', itemId: item.id, processed, total, message: `Checked ${processed} of ${total} products for ${item.product}` });
        },
        onRetry: retry => {
          trace?.('pipeline.match.retry', { itemId: item.id, attempt: retry.attempt, missing: retry.missing }, 'warn');
          trace?.detail(`product check for "${item.product}": attempt ${retry.attempt} failed, asking Gemini again`, retry, 'warn');
        },
        onReading: ({ reading, reused, error }) => {
          trace?.('pipeline.match.reading', { itemId: item.id, read: Boolean(reading), reused }, reading ? 'info' : 'warn');
          if (reading) trace?.detail(`Gemini read "${item.product}" as${reused ? ' (earlier reading)' : ''}`, reading);
          else trace?.detail(`could not read "${item.product}" first; each batch reads it alone`, error ?? 'no reading in the answer', 'warn');
        }
      };
      pending = matchItemCandidates(core, search.candidates, deps)
        .then(outcome => this.matchWider(item, core, search, outcome, deps, storeKeys))
        .then(outcome => this.addStoreNameMatches(item, core, search, outcome, storeKeys));
      pending.then(outcome => {
        trace?.('pipeline.match.completed', {
          itemId: item.id, matched: outcome.results.matches.length, rejected: outcome.results.rejected.length,
          uncertain: outcome.results.uncertain.length, cacheHits: outcome.cachedDecisions,
          sharedWithOtherRequest: outcome.sharedDecisions, modelCalls: outcome.modelCalls, durationMs: outcome.durationMs
        });
        if (trace && trace.mode !== 'off') {
          const { matches, uncertain, rejected } = outcome.results;
          const verdict = ({ product, reason, requirementChecks, preferencesMet }: MatchRow) => ({
            product: product.name, id: product._id, reason,
            ...(requirementChecks.length ? { requirementChecks } : {}),
            ...(preferencesMet.length ? { preferencesMet } : {})
          });
          trace.detail(`Product checks for "${item.product}": ${matches.length} matched, ${uncertain.length} unsure, ${rejected.length} rejected`, {
            ...(outcome.results.requestReadings?.length ? { geminiReadTheRequestAs: outcome.results.requestReadings } : {}),
            savedDecisionsReused: outcome.cachedDecisions,
            ...(outcome.sharedDecisions ? { decisionsSharedWithAnotherCustomer: outcome.sharedDecisions } : {}),
            geminiCalls: outcome.modelCalls,
            matched: matches.map(verdict), uncertain: uncertain.map(verdict), rejected: rejected.map(verdict)
          });
        }
      }, error => {
        this.matches.delete(key);
        trace?.('pipeline.match.failed', { itemId: item.id }, 'warn');
        trace?.detail(`product check for "${item.product}" failed`, error, 'warn');
      });
      this.matches.set(key, pending);
    } else {
      trace?.('pipeline.match.reused', { itemId: item.id });
    }
    return { search, match: await pending };
  }

  /** Search the stores where nothing fitted once more, with fewer words and through the stores' websites. */
  private async matchWider(item: CartItem, core: EngineItem, search: SearchOutcome, outcome: MatchOutcome, deps: MatcherDeps,
    storeKeys: readonly string[] = []): Promise<MatchOutcome> {
    const { db, signal, trace } = this.deps;
    const found = new Set(outcome.results.matches.map(row => storeKeyOf(row.product)));
    const without = storeKeys.filter(key => !found.has(key));
    if (!without.length) return outcome;
    try {
      const excluded = new Set(item.unavailableProductIds);
      const candidates = (await searchWider(db, core, without, search.candidates)).filter(record => !excluded.has(record._id));
      trace?.('pipeline.match.wider', { itemId: item.id, stores: without.length, candidates: candidates.length });
      if (!candidates.length) return outcome;
      const wider = await matchItemCandidates(core, candidates, deps);
      const both = <T>(pick: (results: MatchOutcome['results']) => T[]) => [...pick(outcome.results), ...pick(wider.results)];
      return {
        results: {
          ...outcome.results, totalCandidates: outcome.results.totalCandidates + candidates.length,
          matches: both(results => results.matches), rejected: both(results => results.rejected), uncertain: both(results => results.uncertain)
        },
        cachedDecisions: outcome.cachedDecisions + wider.cachedDecisions, sharedDecisions: outcome.sharedDecisions + wider.sharedDecisions,
        evaluated: outcome.evaluated + wider.evaluated, modelCalls: outcome.modelCalls + wider.modelCalls, durationMs: outcome.durationMs + wider.durationMs
      };
    } catch (error) {
      signal?.throwIfAborted();
      trace?.detail(`could not search wider for "${item.product}"`, error, 'warn');
      return outcome;
    }
  }

  /** Accept products a store's website sells under the requested name. Without an answer the matcher's result stands. */
  private async addStoreNameMatches(item: CartItem, core: EngineItem, search: SearchOutcome, outcome: MatchOutcome,
    storeKeys: readonly string[] = [...new Set(search.candidates.map(storeKeyOf))]): Promise<MatchOutcome> {
    const { db, signal, trace } = this.deps;
    try {
      const { results, added } = await withStoreNameMatches(db, core, outcome.results, storeKeys, item.unavailableProductIds);
      if (!added.length) return outcome;
      trace?.('pipeline.match.storeName', { itemId: item.id, added: added.length });
      trace?.detail(`The store's website sells "${item.product}" as`, added.map(({ _id, name }) => ({ id: _id, name })));
      return { ...outcome, results };
    } catch (error) {
      signal?.throwIfAborted();
      trace?.detail(`could not compare "${item.product}" with the store's website names`, error, 'warn');
      return outcome;
    }
  }

  /** Purchase options for one item in the context of the whole cart. */
  async options(cart: Cart, item: CartItem): Promise<{ options: QuantityPriceOptions; search: SearchOutcome; match: MatchOutcome }> {
    const index = cart.items.findIndex(entry => entry.id === item.id);
    if (index === -1) throw new ValidationError(`Item ${item.id} is not in the cart.`);
    const { plan, contexts } = buildEnginePlan(cart);
    const { search, match } = await this.match(item, comparedStoreKeys(cart));
    return { options: this.price(item.id, match, plan.items[index]!, contexts[index]!), search, match };
  }

  private price(itemId: string, match: MatchOutcome, item: EngineItem, context: ItemContext): QuantityPriceOptions {
    const { trace } = this.deps;
    trace?.('pipeline.price.started', { itemId });
    const started = Date.now();
    const options = buildItemOptions(match.results, item, context);
    trace?.('pipeline.price.completed', { itemId, options: options.optionCount, skipped: options.skipped.length, durationMs: Date.now() - started });
    if (trace && trace.mode !== 'off') {
      trace.detail(`Package and price options for "${item.product}"`, summarizeItemOptions(options));
    }
    return options;
  }

  async calculate(cart: Cart, smallestPackItemId?: string): Promise<CartCalculation> {
    const { db, signal, trace } = this.deps;
    const started = Date.now();
    if (!cart.items.length) throw new ValidationError('The cart has no items to calculate.');
    const { plan, contexts } = buildEnginePlan(cart);
    const storeKeys = comparedStoreKeys(cart);
    const [stores, ...outcomes] = await Promise.all([
      findStoresByKeys(db, [...storeKeys ?? []]), ...cart.items.map(item => this.match(item, storeKeys))
    ]);
    signal?.throwIfAborted();

    for (const item of cart.items) this.progress({ stage: 'price', itemId: item.id, message: `Working out packages and prices for ${item.product}` });
    const priceItems = () => cart.items.map((item, index) => {
      const options = this.price(item.id, outcomes[index]!.match, plan.items[index]!, contexts[index]!);
      if (item.id === smallestPackItemId) keepSmallestPacks(options);
      return options;
    });
    let files = priceItems();
    const diagnostics = cart.items.map((item, index): ItemDiagnostics => {
      const { search, match } = outcomes[index]!;
      const options = files[index]!;
      return {
        itemId: item.id,
        product: item.product,
        candidates: Math.max(search.candidates.length, match.results.totalCandidates),
        totalMatched: search.totalMatched,
        truncated: search.truncated,
        matched: match.results.matches.length,
        uncertain: match.results.uncertain.length,
        rejected: match.results.rejected.length,
        pricedOptions: options.optionCount,
        skippedOptions: options.skipped.length,
        cachedDecisions: match.cachedDecisions,
        modelCalls: match.modelCalls,
        uncertainExamples: match.results.uncertain.slice(0, 3).map(row => `${row.product.name}: ${row.reason}`),
        ...(match.results.matches.length ? {} : { closestProducts: closestProductNames(plan.items[index]!, match.results) })
      };
    });

    trace?.('pipeline.optimize.started', { items: cart.items.length, mode: cart.mode });
    this.progress({ stage: 'optimize', message: 'Comparing complete baskets in each store' });
    const optimizeStarted = Date.now();
    let result = optimizeCart(files, plan, cart.mode, storeKeys);
    const stock = activeStoreKeys() ? await checkBasketStock(db, result, files) : null;
    signal?.throwIfAborted();
    const checksStock = Boolean(stock && (stock.unavailable.size || Object.keys(stock.confirmed).length));
    /** Compare the stores again with these records, and only with products that are in stock. */
    const compareAgain = (current: Map<string, CatalogRecord>, gone?: boolean) => {
      if (current.size) {
        useRecords(outcomes, current, gone);
        files = priceItems();
      }
      const restocked = checksStock && applyBasketStock(files, result, stock!);
      if (current.size || restocked) result = optimizeCart(files, plan, cart.mode, storeKeys);
    };
    compareAgain(stock?.repriced ?? new Map());
    const splitBaskets = () => ({ cheapest: optimizeSplit(files, plan, 'cheapest'), 'preferences-first': optimizeSplit(files, plan, 'preferences-first') });
    let splits = splitBaskets();
    trace?.('pipeline.optimize.completed', {
      completeStores: result.storeComparisons.length, excludedStores: result.excludedStores.length, durationMs: Date.now() - optimizeStarted
    });
    const recommended = result.recommendedBasket;
    trace?.detail('basket comparison', {
      recommended: recommended ? `${storeDisplayName(recommended.retailer, recommended.storeId)}: ₪${recommended.totalPriceIls}` : 'none',
      ...(result.storeComparisons.length ? {
        'stores with everything': result.storeComparisons.map(store => `${storeDisplayName(store.retailer, store.storeId)}: from ₪${store.cheapest.totalPriceIls}`)
      } : {}),
      ...(result.excludedStores.length ? {
        'stores missing items': result.excludedStores.map(store =>
          `${storeDisplayName(store.retailer, store.storeKey.split(':')[3] ?? '')}: ${store.missingItems.map(missing => missing.product).join(', ') || store.reason || 'incomplete'}`)
      } : {})
    });
    trace?.('pipeline.verify.started');
    this.progress({ stage: 'verify', message: 'Double-checking every price against the catalog' });
    const verifyStarted = Date.now();
    let checked = await checkedForMode(db, cart.mode, result, splits, plan, cart.budget);
    if (!checked.verification.passed) {
      // A price can change after the search, by a new price list or by another customer's website check.
      trace?.detail('the prices changed during the calculation, so it is repeated with the current ones', checked.verification.failures, 'warn');
      compareAgain(await findProductsByIds(db, outcomes.flatMap(({ match }) => match.results.matches.map(row => row.product._id))), true);
      splits = splitBaskets();
      checked = await checkedForMode(db, cart.mode, result, splits, plan, cart.budget);
    }
    const { status, verification } = checked;
    trace?.('pipeline.verify.completed', {
      status, checkedBaskets: verification.checkedBaskets, checkedLines: verification.checkedLines,
      failures: verification.failures.length, durationMs: Date.now() - verifyStarted
    }, verification.passed ? 'info' : 'warn');
    if (!verification.passed) trace?.detail('the basket double-check found problems', verification.failures, 'warn');
    return {
      ...checked,
      itemsVersion: cart.itemsVersion,
      requestFingerprint: contexts[0]!.requestFingerprint,
      itemIds: cart.items.map(item => item.id),
      ...(stock && { confirmedStock: stock.confirmed }),
      itemDiagnostics: diagnostics,
      priceLists: Object.fromEntries([...stores].flatMap(([key, { priceUpdatedAtRange: { max } }]) => max ? [[key, max]] : [])),
      calculatedAt: new Date(),
      durationMs: Date.now() - started
    };
  }
}
