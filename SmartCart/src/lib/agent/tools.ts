import type { Db } from 'mongodb';
import { getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { findProducts, findProductsByIds } from '@/lib/db/products.repository';
import { containerType, documentsContainer } from '@engine/smartcart-package.mjs';
import { archiveCart, memoryKey, previousCart, savePantryAnswers, saveShoppingMemory, type PantryMemory, type ShoppingMemory } from '@/lib/db/shopping-memory.repository';
import { corroborateRequirement } from '@engine/smartcart-requirement-evidence.mjs';
import { LANGUAGE_NAMES, type Language } from '@/lib/i18n/language';
import type { MoveInState } from '@/lib/shared/move-in';
import type { ReceiptReview } from '@/lib/shared/receipt';
import { ValidationError } from '@/lib/shared/errors';
import type { Cart, CartItem, ConstraintEvidence, PantryCheck, PendingClarification, ProductIdentification, ShoppingChoice, ShoppingContinuation } from '@/lib/shared/types';
import { applyCartOperations, formatQuantity, type CartOperation } from '@/lib/shopping/cart-ops';
import { saleText, summarizeCalculationForAgent, summarizeCartForAgent, toCartView } from '@/lib/shopping/cart-view';
import { isCalculationFresh, modeLabel, selectableStoreKeys, shownBaskets } from '@/lib/shopping/optimizer';
import type { CartPipeline, PipelineProgress } from '@/lib/shopping/pipeline';
import { summarizeItemOptions } from '@/lib/shopping/quantity';
import {
  asksWhichVersion, assertShoppingPlanHeadcount, assertUserQuote, findMention, isHeadcountCorrection, validateConstraintUpdate, validateDirectItems, validateQuantity, validateRecipePlan,
  validateSearchTerms, type NewItemFields
} from '@/lib/shopping/request-items';
import { exploreProducts } from '@/lib/shopping/search';
import type { TerminalTrace } from '@/lib/server/terminal-trace';
import { isMilkLine, substituteChoice } from '@/lib/shopping/substitutions';
import { storeDisplayName } from '@/lib/catalog/normalize';
import { comparedStoreKeys, isActiveStore } from '@/lib/catalog/production-stores';
import {
  AddItemsArgsSchema, AddItemsInputSchema, AddRecipeArgsSchema, AddRecipeInputSchema, ClarificationArgsSchema, ClearCartArgsSchema, CompareCheaperArgsSchema, RestoreCartArgsSchema, EmptyArgsSchema,
  CompareProduceWasteArgsSchema, CreateToppingPollArgsSchema, FindRememberedProductArgsSchema, MealMenuArgsSchema, PhotoMealArgsSchema, TravelBreakfastArgsSchema,
  CompareBasketPromotionsArgsSchema, MoveInBasketArgsSchema, ReviewReceiptArgsSchema,
  ExplainArgsSchema, ItemIdsArgsSchema, OfferBasketTransferArgsSchema, RememberBrandArgsSchema, RememberPantryArgsSchema, RemoveItemsArgsSchema, ReplaceProductArgsSchema, ResetProductArgsSchema, ResizeShoppingPlanArgsSchema, SearchProductsArgsSchema, SearchProductsDeclarationSchema,
  SelectStoreArgsSchema, SetBudgetArgsSchema, SetComparedStoresArgsSchema, SetConstraintsArgsSchema, SetModeArgsSchema, SetQuantityArgsSchema,
  SetSearchTermsArgsSchema, ShoppingAnswersArgsSchema, ShoppingChoicesArgsSchema, UpdateCartArgsSchema, UpdateCartDeclarationSchema, type CartOperationInput
} from '@/lib/agent/schemas';
import { requiredQualifiersIn } from '@engine/smartcart-request-coverage.mjs';
import { choicesInOtherLanguage, needsRecipeChoice, needsSweetType, shoppingChoiceQuestion, type ShoppingChoiceReply } from '@/lib/agent/shopping-choices';
import { cartQuestion, explicitlyAddsToCart, keptCartMessage, repeatsCartProduct, type NamedLine } from '@/lib/agent/shopping-continuation';
import { applyDetails, detailsQuestion } from '@/lib/agent/shopping-details';
import { savingsCopy, savingsMessage } from '@/lib/agent/savings-message';
import { transferMessage } from '@/lib/agent/transfer-message';
import { compareCheaperBasket, fitsBudget, sameBasketOffer } from '@/lib/shopping/cheaper-basket';
import { isSnack, KEEP_SNACKS, REMOVE_SNACKS, RESTORE_CART } from '@/lib/shopping/cart-history';
import { selectBasket } from '@/lib/shopping/optimizer';
import { formatIls } from '@/lib/client/format';
import { stockAlternatives } from '@/lib/shopping/stock-alternatives';
import { mealMenu } from '@/lib/shopping/meal-menu';
import { compareProduceWaste, produceWasteMessage } from '@/lib/shopping/produce-waste';
import { createToppingPoll } from '@/lib/db/topping-polls.repository';
import { validateToppingPollPlan } from '@/lib/shopping/topping-poll';
import { withLocalizedStores } from '@/lib/i18n/display';
import { groupCopy } from '@/lib/i18n/group';
import { messages } from '@/lib/i18n/messages';
import { identifyProduct } from '@/lib/agent/product-identification';
import { moveInRecipe } from '@/lib/shopping/move-in';
import { receiptDocument, reviewReceiptMessage } from '@/lib/shopping/receipt-review';
import { basketPromotionReport, basketPromotionsMessage, examplePromotionMessage, type PromotionLookup } from '@/lib/shopping/basket-promotions';
import { promotionQuestion } from '@/lib/agent/quantity-promotion';
import { clearerPhotoMessage, photoDescription } from '@/lib/agent/photo-description';
import type { AgentTool, ToolExecutionContext, ToolResult } from '@/lib/agent/loop';
import type { z } from 'zod';

export interface ShoppingToolContext {
  db: Db;
  sessionId: string;
  ownerId?: string;
  language?: Language;
  memory?: ShoppingMemory[];
  shoppingChoice?: ShoppingChoiceReply;
  choiceApplied?: boolean;
  continuation?: ShoppingContinuation;
  hasPhoto?: boolean;
  receiptReview?: ReceiptReview;
  promotionLookup?: PromotionLookup;
  productIdentification?: ProductIdentification;
  savingsApproval?: NonNullable<PendingClarification['savings']>;
  userMessage: { id: string; text: string };
  hasPendingClarification?: boolean;
  clarifiedRequest?: { id: string; text: string; createdAt: Date; confirmed: boolean };
  /** Questions asked together that the customer answered in their own words, and the request behind them. */
  openDetails?: { pending: PendingClarification; request: { id: string; text: string; createdAt: Date } };
  /** The customer request behind a still-open shopping menu, kept even when the reply does not name a button. */
  menuRequest?: string;
  pipeline: CartPipeline;
  trace?: TerminalTrace;
  /** Pipeline progress is forwarded to the tool that is currently running. */
  setProgressTarget: (target: ((progress: PipelineProgress) => void) | null) => void;
  onCartSaved: (cart: Cart) => void;
  /** Quotes and request spans already applied in this run. */
  coveredQuotes: string[];
}

function rememberBrand(item: Pick<CartItem, 'searchTerms' | 'constraintEvidence'>): ShoppingMemory[] {
  const topic = memoryKey(item.searchTerms[0] ?? '');
  const evidence = item.constraintEvidence.filter(entry => entry.kind === 'BRAND');
  return topic && evidence.length ? [{ type: 'brand', topic, terms: item.searchTerms, evidence }] : [];
}

function withRememberedBrand<T extends NewItemFields>(item: T, memory: ShoppingMemory[]): T {
  if (item.constraintEvidence.some(entry => entry.kind === 'BRAND')) return item;
  const topic = memoryKey(item.searchTerms[0] ?? '');
  const favorite = memory.find(entry => entry.type === 'brand' && entry.topic === topic)
    ?? memory.find(entry => entry.type === 'brand' && entry.terms.some(term => memoryKey(term) === topic));
  if (favorite?.type !== 'brand') return item;
  const evidence = favorite.evidence.filter(entry => !item.constraintEvidence.some(current => current.value === entry.value));
  return { ...item, constraintEvidence: [...item.constraintEvidence, ...evidence],
    requirements: [...item.requirements, ...brandValues(evidence, 'REQUIREMENT')],
    preferences: [...item.preferences, ...brandValues(evidence, 'PREFERENCE')] };
}

const brandValues = (evidence: ConstraintEvidence[], type: ConstraintEvidence['type']) => evidence.filter(entry => entry.type === type).map(entry => entry.value);

const PURCHASED = /(?<!\p{L})(?:bought|purchased|קניתי|רכשתי|اشتريت|купил[аи]?|куплен[оы]?)(?!\p{L})/iu;
const AT_HOME = /(?<!\p{L})(?:i (?:already )?have|we (?:already )?have|at home i have|יש לי|יש לנו|عندي|لدينا|لدي|موجود عندي|у меня есть|у нас есть)(?!\p{L})/iu;
const USED_UP = /(?<!\p{L})(?:ran out of|no longer have|don['’]t have|haven['’]t bought|didn['’]t buy|out of|אין לי|נגמר לי|אין לנו|לא קניתי|לא רכשתי|خلص عندي|ما عندي|ليس لدي|لم أشتر|у меня нет|не купил[аи]?|закончился|закончилась|закончились)(?!\p{L})/iu;
const COOKING_IDEA = /(?<!\p{L})(?:what (?:can|could) (?:i|we) (?:make|cook|prepare)|מה (?:אפשר|אני יכול(?:ה)?) להכין|شو ممكن (?:أعمل|أطبخ)|ماذا يمكنني (?:أن )?(?:أطبخ|أحضر)|что (?:можно|мне) приготовить)(?!\p{L})/iu;
// Starting a new cart also empties the current one (it stays restorable): "סל חדש", "start over".
export const CLEAR_CART = /(?<!\p{L})(?:(?:empty|clear|reset) (?:my |the |this )?(?:cart|basket)|(?:remove|delete) (?:all items|everything)|(?:start (?:(?:my |the |this )?(?:cart|basket) )?(?:over|fresh|again)|(?:a |my )?new (?:cart|basket))|(?:סל|עגלה|קנייה|קניה) חדש(?:ה)?|(?:להתחיל|תתחיל|תתחילי|נתחיל|מתחיל|מתחילה)(?: את)?(?: ה?(?:סל|עגלה|קנייה|קניה))? (?:מחדש|מההתחלה|מאפס)|سلة جديدة|(?:нов(?:ая|ую) корзин(?:а|у)|начать заново)|(?:לרוקן|ת?רוק(?:ן|ני)|ת?נקה|ת?נקי|לנקות|למחוק|ת?מחקי?|לאפס|תאפסי?).{0,16}(?:הסל|העגלה|הכל|הכול)|(?:افرغ|أفرغ|امسح|احذف).{0,15}(?:السلة|الكل)|(?:очисти(?:ть|те)?|опустоши(?:ть)?).{0,15}корзину)(?!\p{L})/iu;

function pantryMatch(item: Pick<NewItemFields, 'requirements' | 'searchTerms'>, memory: ShoppingMemory[]): PantryMemory | undefined {
  if (item.requirements.length) return;
  const topic = memoryKey(item.searchTerms[0] ?? '');
  return memory.find((entry): entry is PantryMemory => entry.type === 'pantry' && entry.inStock &&
    (entry.topic === topic || entry.terms.some(term => memoryKey(term) === topic)));
}

async function applyChosenProduct<T extends NewItemFields>(context: ShoppingToolContext, requestText: string, items: T[]): Promise<T[]> {
  const selected = context.shoppingChoice;
  if (!selected?.selection || selected.menu.kind !== 'product' || selected.menu.requestText !== requestText) return items;
  if (items.length !== 1 || ('optional' in items[0]! && items[0].optional)) {
    throw new ValidationError('Use one required shopping line for the product the customer chose.');
  }
  const item = items[0]!;
  const qualifiers = requiredQualifiersIn(requestText);
  if (qualifiers.some(value => !item.requirements.some(requirement => memoryKey(requirement) === memoryKey(value)))) {
    throw new ValidationError(`Keep the customer's required product qualifiers on the selected item: ${qualifiers.join(', ')}.`);
  }
  const productId = selected.selection.productId;
  if (!productId) return items;
  const product = (await findProductsByIds(context.db, [productId])).get(productId);
  if (!product?.productCode) throw new ValidationError('The chosen product is no longer in the catalog. Offer other products and let the customer choose.');
  for (const requirement of item.requirements) {
    const kind = item.constraintEvidence.find(entry => entry.type === 'REQUIREMENT' && entry.value === requirement)?.kind ?? 'OTHER';
    if (corroborateRequirement(requirement, product, kind).result !== 'MET') {
      throw new ValidationError(`The chosen product does not verify the requirement ${requirement}. Offer other products that meet it.`);
    }
  }
  return [{ ...item, product: product.name, catalogProductCode: product.productCode }];
}

const storeName = (storeKey: string) => {
  const [retailer = storeKey, , , storeId = ''] = storeKey.split(':');
  return storeDisplayName(retailer, storeId);
};

function itemsById(cart: Cart, ids: string[]): CartItem[] {
  return ids.map(id => {
    const item = cart.items.find(entry => entry.id === id);
    if (!item) throw new ValidationError(`No cart item has id ${id}. Current ids: ${cart.items.map(entry => `${entry.id} (${entry.product})`).join(', ') || 'none'}.`);
    return item;
  });
}

function mentionsAmount(text: string, amount: number): boolean {
  return new RegExp(`(?<![\\d.,])${String(amount).replace('.', '[.,]')}(?![\\d])`, 'u').test(text);
}

/** Hebrew joins "the", "in", "and" and similar words to the noun: המבצע, במבצע, ומבצעים. */
const PROMOTION_WORDING = /(?<!\p{L})(?:[ובהלמכש]{0,3}מבצע(?:ים|י)?|quantity offers?|bundle offers?|promotions?|deals?|(?:و?ال)?عروض(?: الكمية)?|акци(?:я|и|ю|й))(?!\p{L})/iu;
/** The customer asks for a quantity, rather than asking about an offer that has one. */
const QUANTITY_EDIT = /(?<!\p{L})ו?(?:תשנ[הי]|שנ[הי]|תעדכ(?:ן|ני)|עדכ(?:ן|ני)|תגדילי?|הגדל|תקטי(?:ן|ני)|הקטן|תעש[הי]|תשי(?:ם|מי)|שי(?:ם|מי)|תוסי(?:ף|פי)|תוריד(?:י)?|תביא(?:י)?|רוצה|צרי(?:ך|כה)|במקום|change|increase|reduce|set|make it|want|need|add|instead|غيّر|غير|عدّل|أريد|измени|увеличь|уменьши|хочу|нужно)(?!\p{L})/iu;

function additionSource(context: ShoppingToolContext, requestText: string) {
  const previous = context.clarifiedRequest;
  if (!previous) return context.userMessage;
  if (previous.text.includes(requestText)) return previous;
  if (!previous.confirmed && context.userMessage.text.includes(requestText)) return context.userMessage;
  throw new ValidationError('Copy requestText verbatim from the original customer request shown under "Request awaiting clarification", including its amounts and qualifiers.');
}

/** Convert one validated tool operation into a cart operation, enforcing grounding rules. */
async function toCartOperation(input: CartOperationInput, cart: Cart, context: ShoppingToolContext, covered: string[]): Promise<CartOperation> {
  const message = context.userMessage.text;
  const others = covered.filter(quote => quote !== ('requestText' in input ? input.requestText : undefined));
  switch (input.op) {
    case 'add_items': {
      const source = additionSource(context, input.requestText);
      const items = validateDirectItems(input, source.text, others);
      if (source === context.clarifiedRequest && items.some(item => cart.items.some(existing =>
        existing.origin.type === 'DIRECT' && existing.origin.messageId === source.id && existing.sourceText === item.sourceText
      ))) throw new ValidationError('Some of these products are already in the cart from this request. Add only the remaining products.');
      return { op: 'add_items', items, messageId: source.id };
    }
    case 'add_recipe': {
      // A short headcount can also answer a question for a new plan already in progress.
      if (!context.hasPendingClarification && isHeadcountCorrection(message)) {
        const activePlans = cart.recipePlans.filter(plan => !plan.moveIn &&
          cart.items.some(item => item.origin.type === 'RECIPE' && item.origin.recipePlanId === plan.id)
        );
        if (activePlans.length === 1) {
          throw new ValidationError(`This is a headcount correction for the existing plan ${activePlans[0]!.id}. Use resizeShoppingPlan with its current item IDs.`);
        }
        if (activePlans.length > 1) {
          throw new ValidationError('This message only gives a headcount. Determine which existing plan it refers to before using resizeShoppingPlan. Ask for clarification if the plan is unclear.');
        }
      }
      const source = additionSource(context, input.requestText);
      const previous = context.clarifiedRequest;
      if (previous && source === previous && cart.recipePlans.some(plan =>
        plan.requestText === input.requestText && plan.createdAt >= previous.createdAt
      )) throw new ValidationError('This shopping plan is already in the cart from this request. Add only the remaining plans.');
      const { plan, ingredients } = validateRecipePlan({ requestText: input.requestText, ...input.recipe }, source.text, others, previous?.text ?? context.menuRequest, message);
      return { op: 'add_recipe', plan, ingredients };
    }
    case 'resize_plan':
      assertShoppingPlanHeadcount(message, input.userQuote, input.servings);
      return { op: 'resize_plan', planId: input.planId, servings: input.servings,
        quantities: input.quantities.map(entry => ({ itemId: entry.itemId, quantity: validateQuantity(entry.quantity) })) };
    case 'remove_items':
      assertUserQuote(message, input.userQuote, 'Removing items');
      itemsById(cart, input.itemIds);
      return { op: 'remove_items', itemIds: input.itemIds };
    case 'set_quantity':
      assertUserQuote(message, input.userQuote, 'Changing a quantity');
      itemsById(cart, [input.itemId]);
      return { op: 'set_quantity', itemId: input.itemId, quantity: validateQuantity(input.quantity) };
    case 'set_constraints': {
      assertUserQuote(message, input.userQuote, 'Changing requirements or preferences');
      const [item] = itemsById(cart, [input.itemId]);
      return { op: 'set_constraints', itemId: input.itemId, ...validateConstraintUpdate(item!, input.constraints, message) };
    }
    case 'set_search_terms':
      itemsById(cart, [input.itemId]);
      return { op: 'set_search_terms', itemId: input.itemId, searchTerms: validateSearchTerms(input.searchTerms) };
    case 'replace_product': {
      assertUserQuote(message, input.userQuote, 'Swapping a product');
      const item = itemsById(cart, [input.itemId])[0]!;
      const milk = isMilkLine(item);
      const milkLines = milk ? cart.items.filter(isMilkLine) : [];
      if (milkLines.length > 1) {
        const matches = milkLines.filter(line => {
          const nameIsUnique = milkLines.every(other => other.id === line.id || other.product !== line.product);
          return (nameIsUnique && findMention(message, line.product)) || line.requirements.some(requirement => findMention(message, requirement));
        });
        if (matches.length !== 1 || matches[0]?.id !== item.id) throw new ValidationError('Ask which milk line to replace before making a change.');
      }
      const choice = await substituteChoice(context.db, cart, input.itemId, input.productId, milk);
      return {
        op: 'replace_catalog_product', itemId: input.itemId, product: choice.product.name, catalogProductCode: choice.product.productCode,
        ...(choice.quantity ? { quantity: choice.quantity } : {}),
        requirements: choice.requirements, constraintEvidence: choice.constraintEvidence
      };
    }
    case 'reset_product':
      assertUserQuote(message, input.userQuote, 'Undoing a product swap');
      itemsById(cart, [input.itemId]);
      return { op: 'reset_catalog_product', itemId: input.itemId };
    case 'set_mode':
      assertUserQuote(message, input.userQuote, 'Changing the shopping mode');
      return { op: 'set_mode', mode: input.mode };
    case 'set_budget': {
      const source = context.clarifiedRequest?.text.includes(input.userQuote) ? context.clarifiedRequest.text : message;
      assertUserQuote(source, input.userQuote, 'Changing the budget');
      if (input.budgetIls === undefined) return { op: 'set_budget', budget: null };
      if (Math.abs(input.budgetIls * 100 - Math.round(input.budgetIls * 100)) > 1e-7) throw new ValidationError('budgetIls can have at most two decimals.');
      if (!mentionsAmount(source, input.budgetIls)) throw new ValidationError(`The budget ₪${input.budgetIls} is not stated in the customer's message.`);
      return { op: 'set_budget', budget: { amountIls: input.budgetIls, exclusive: input.budgetExclusive ?? false } };
    }
    case 'select_store': {
      assertUserQuote(message, input.userQuote, 'Selecting a store');
      if (!input.storeKey) return { op: 'select_store', storeKey: null };
      const stores = selectableStoreKeys(cart);
      if (!stores.includes(input.storeKey)) {
        const compared = comparedStoreKeys(cart);
        const addFirst = compared && !compared.includes(input.storeKey) && isActiveStore(input.storeKey)
          ? ' The customer can have it compared: call setComparedStores with it in the list, then optimizeBasket, then selectStore.' : '';
        throw new ValidationError(`Store ${input.storeKey} is not in the current comparison. Compared stores: ${stores.join(', ') || 'none (call optimizeBasket first)'}.${addFirst}`);
      }
      return { op: 'select_store', storeKey: input.storeKey };
    }
    case 'set_stores':
      assertUserQuote(message, input.userQuote, 'Changing the compared stores');
      return { op: 'set_stores', storeKeys: input.storeKeys };
    case 'clear':
      assertUserQuote(message, input.userQuote, 'Clearing the cart');
      if (!CLEAR_CART.test(input.userQuote)) throw new ValidationError('Clearing requires an explicit customer request to empty the cart.');
      return { op: 'clear' };
  }
}

async function withProgress<T>(context: ShoppingToolContext, tool: ToolExecutionContext, work: () => Promise<T>): Promise<T> {
  context.setProgressTarget(progress => tool.progress(progress.message, progress.processed, progress.total));
  try {
    return await work();
  } finally {
    context.setProgressTarget(null);
  }
}

function tool<S extends z.ZodType>(definition: Omit<AgentTool, 'execute' | 'argsSchema'> & {
  argsSchema: S;
  execute: (args: z.infer<S>, context: ToolExecutionContext) => Promise<ToolResult>;
}): AgentTool {
  return definition as unknown as AgentTool;
}

/** Calculate, verify and persist the cart. Shared by optimizeBasket and run finalization. */
export async function calculateAndSave(context: ShoppingToolContext): Promise<Cart> {
  const cart = await getOrCreateCart(context.db, context.sessionId);
  if (!cart.items.length) return cart;
  const calculation = await context.pipeline.calculate(cart);
  context.trace?.('cart.calculation.saving', { revision: cart.revision, status: calculation.status, calculationMs: calculation.durationMs });
  const saved = await saveCart(context.db, context.sessionId, cart.revision, { ...mutableFields(cart), calculation }, { group: context.userMessage.id });
  context.onCartSaved(saved);
  return saved;
}

/** The cart-changing tools Gemini is given; updateCart is their hidden batched form. */
export const CART_TOOL_NAMES = new Set([
  'addItems', 'addRecipe', 'addMealMenu', 'addTravelBreakfast', 'setMoveInBasket', 'resizeShoppingPlan', 'removeItems', 'setQuantity', 'setConstraints', 'setSearchTerms',
  'replaceProduct', 'resetProduct', 'setShoppingMode', 'setBudget', 'selectStore', 'setComparedStores', 'clearCart', 'updateCart', 'restorePreviousCart', 'compareCheaperBasket'
]);

/**
 * Wording that another cart call in the same Gemini turn covers ("under ₪50" for a setBudget next
 * to an addRecipe), so it does not count as unassigned. Only wording from the message counts.
 */
function siblingQuotes(context: ShoppingToolContext, siblings: ToolExecutionContext['siblings']): string[] {
  const values = (siblings ?? []).filter(call => CART_TOOL_NAMES.has(call.name)).flatMap(call => {
    const operations = Array.isArray(call.args.operations) ? call.args.operations as Array<Record<string, unknown>> : [];
    return [call.args, ...operations].flatMap(entry => [entry?.requestText, entry?.userQuote]);
  });
  return values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()) &&
    (context.userMessage.text.includes(value.trim()) || context.clarifiedRequest?.text.includes(value.trim()) === true));
}

export function createShoppingTools(context: ShoppingToolContext): AgentTool[] {
  const loadCart = () => getOrCreateCart(context.db, context.sessionId);
  /**
   * A drink for the road must come in its own bottle, can or carton. Before the plan is saved, check
   * that some catalog product of that drink documents the container, so the basket can be completed.
   */
  async function assertPortableDrink(drink: { name: string; coreSearchTerm: string; searchTerms?: string[]; quantity: { unit: string } }) {
    const storeKeys = comparedStoreKeys(await loadCart());
    const { products } = await findProducts(context.db, { terms: [drink.coreSearchTerm, ...(drink.searchTerms ?? [])], storeKeys, limit: 400 });
    if (products.some(record => documentsContainer(record, containerType(drink.quantity.unit)))) return;
    throw new ValidationError(`No catalog product for "${drink.coreSearchTerm}" states a ${drink.quantity.unit}, so it cannot be priced. ` +
      'Choose a drink whose catalog name says בקבוק, פחית or קרטון (check with searchProducts), and use that container.');
  }
  const overlaps = (left: string, right: string) => left.includes(right) || right.includes(left);
  let appliedAddition = false;
  let choiceLanguageChecked = false;
  /** Ask Gemini once to rewrite choices it wrote in a language the customer does not use. */
  const assertChoiceLanguage = (options: Parameters<typeof choicesInOtherLanguage>[0]) => {
    const language = context.language ?? 'en';
    if (choiceLanguageChecked || !choicesInOtherLanguage(options, language)) return;
    choiceLanguageChecked = true;
    throw new ValidationError(`The customer reads ${LANGUAGE_NAMES[language]}. Call this tool again with the same options, writing every title and description in ${LANGUAGE_NAMES[language]}. Only the ingredients stay in Hebrew.`);
  };
  let waitingFor: PendingClarification | undefined;
  const continuation = (sourceMessageId: string): ShoppingContinuation => ({
    ...(context.continuation?.sourceMessageId === sourceMessageId ? context.continuation : { sourceMessageId }),
    ...(context.shoppingChoice?.selection && !context.choiceApplied
      ? { selected: { menu: context.shoppingChoice.menu, selection: context.shoppingChoice.selection } } : {})
  });
  /** Whether the customer still has to say if these lines join the cart or start a new one. */
  const destinationUnclear = (cart: Cart, newLines: readonly NamedLine[], source: { id: string; text: string }, flow: ShoppingContinuation) =>
    flow.destination ? flow.itemsVersion !== cart.itemsVersion
      : !cart.items.some(item => item.origin.type === 'DIRECT' && item.origin.messageId === source.id) &&
        !explicitlyAddsToCart(source.text) && repeatsCartProduct(cart.items, newLines) &&
        (!context.clarifiedRequest || Boolean(context.shoppingChoice) || Boolean(context.continuation));
  const ask = (clarification: PendingClarification): ToolResult => {
    waitingFor ??= clarification;
    return { data: { asked: true }, summary: 'Asked for confirmation', clarification: waitingFor };
  };

  /** Validate, apply and save cart operations as one revision. Shared by every cart tool. */
  async function applyOperations(inputs: CartOperationInput[], siblings: ToolExecutionContext['siblings'], checkDestination = true,
    details?: { menu?: ReturnType<typeof mealMenu>; portableDrink?: { name: string; quantity: CartItem['quantity'] };
      moveIn?: { state: MoveInState; planId?: string } }): Promise<ToolResult> {
    if (context.savingsApproval) throw new ValidationError('Use compareCheaperBasket to apply the exact comparison the customer approved.');
    if (context.continuation?.destination === 'replace' && inputs.some(input => input.op === 'clear')) {
      throw new ValidationError('Do not clear the existing cart. Call addItems or addRecipe with the original request. The new list replaces it automatically once validated.');
    }
    if (waitingFor && (waitingFor.quantityPromotion || inputs.some(input => 'requestText' in input || input.op === 'set_budget'))) {
      return ask(waitingFor);
    }
    if (PROMOTION_WORDING.test(context.userMessage.text) || siblings?.some(call => call.name === 'compareBasketPromotions')) {
      const inferredQuantity = inputs.some(input => input.op === 'set_quantity' &&
        (!input.userQuote || !QUANTITY_EDIT.test(input.userQuote) || PROMOTION_WORDING.test(input.userQuote)));
      if (inferredQuantity) throw new ValidationError('Keep the current quantity while comparing offers. Use compareBasketPromotions to ask for approval.');
    }
    const selected = context.shoppingChoice;
    const offered = (siblings ?? []).filter(call => call.name === 'offerShoppingChoices')
      .flatMap(call => typeof call.args.requestText === 'string' && call.args.requestText.trim() ? [call.args.requestText] : []);
    if (inputs.some(input => 'requestText' in input && offered.some(quote => overlaps(quote, input.requestText)))) {
      throw new ValidationError('Wait for the customer to pick before adding products for that choice.');
    }
    if (selected && !selected.selection && inputs.some(input => 'requestText' in input)) {
      throw new ValidationError('The customer asked for alternatives. Call offerShoppingChoices before adding a product or plan.');
    }
    const cart = await loadCart();
    const quotes = inputs.flatMap(operation =>
      'requestText' in operation ? [operation.requestText] : 'userQuote' in operation ? [operation.userQuote] : []);
    const previous = context.clarifiedRequest;
    const previouslyAdded = previous ? cart.items.flatMap(item =>
      item.origin.type === 'DIRECT' && item.origin.messageId === previous.id && item.sourceText ? [item.sourceText] : []
    ) : [];
    const covered = [...context.coveredQuotes, ...previouslyAdded, ...siblingQuotes(context, siblings), ...quotes];
    const operations: CartOperation[] = [];
    const updates: ShoppingMemory[] = [];
    const memory = context.memory ?? [];
    const source = context.clarifiedRequest ?? context.userMessage;
    const flow = continuation(source.id);
    const fromHome = new Set<string>();
    let usedChoice = false;
    let ingredients: ShoppingChoice['ingredients'];
    const mayAskDestination = (checkDestination || flow.destination === 'replace') && !appliedAddition && cart.items.length > 0;
    for (const input of inputs) {
      const operation: CartOperation = details?.moveIn && input.op === 'add_recipe' && !input.recipe.ingredients.length
        ? { op: 'add_recipe', plan: { ...input.recipe, requestText: input.requestText }, ingredients: [] }
        : await toCartOperation(input, cart, context, covered);
      if ('requestText' in input && selected?.selection && overlaps(input.requestText, selected.menu.requestText)) {
        if (input.requestText !== selected.menu.requestText) {
          throw new ValidationError('Use the exact original requestText from the selected shopping choice.');
        }
        if (context.choiceApplied || usedChoice) throw new ValidationError('The selected choice was already added to the cart.');
        if (selected.menu.kind === 'recipe' && operation.op !== 'add_recipe') {
          throw new ValidationError('Use addRecipe for the preparation method the customer selected.');
        }
        usedChoice = true;
      }
      if (operation.op === 'add_items' && 'requestText' in input) {
        updates.push(...operation.items.flatMap(rememberBrand));
        operation.items = await applyChosenProduct(context, input.requestText, operation.items.map(item => withRememberedBrand(item, memory)));
      }
      if (operation.op === 'add_recipe' && 'requestText' in input) {
        const { menu, portableDrink, moveIn } = details ?? {};
        if (moveIn) {
          operation.plan.moveIn = moveIn.state;
          operation.updatePlanId = moveIn.planId;
        }
        if (menu) {
          operation.plan.meals = menu.meals;
          operation.ingredients = operation.ingredients.map(ingredient => ({
            ...ingredient, mealUses: menu.uses(ingredient.name), servingGroup: menu.servingGroup(ingredient.name)
          }));
        }
        if (portableDrink) {
          operation.ingredients = operation.ingredients.map(ingredient => ingredient.name === portableDrink.name
            ? { ...ingredient, quantity: portableDrink.quantity } : ingredient);
        }
        const required = operation.ingredients.filter(ingredient => !ingredient.optional);
        if (selected?.menu.kind === 'recipe') ingredients = required.map(({ name, searchTerms }) => ({ name, searchTerms }));
        if (!moveIn && selected?.menu.kind !== 'product') {
          if (COOKING_IDEA.test(source.text) && AT_HOME.test(source.text) &&
              !memory.some(entry => entry.type === 'pantry' && entry.confirmedFor === source.id)) {
            throw new ValidationError('Record the products the customer said they have with rememberPantryItems before adding this recipe.');
          }
          const coveredAtHome = new Set<string>();
          const unanswered = new Map<string, PantryCheck>();
          for (const ingredient of required) {
            const stocked = ingredient.name === portableDrink?.name ? undefined : pantryMatch(ingredient, memory);
            if (!stocked) continue;
            const answer = stocked.confirmedFor === source.id ? true
              : flow.pantryAnswers?.[stocked.topic] ?? (flow.pantryAsked ? false : undefined);
            if (answer === undefined) unanswered.set(stocked.topic, { topic: stocked.topic, product: stocked.product });
            else if (answer) coveredAtHome.add(ingredient.name);
          }
          if (unanswered.size) {
            // Ask about every remembered product, and the cart if needed, in one message.
            const lines = required.filter(ingredient => !coveredAtHome.has(ingredient.name));
            return ask(detailsQuestion(context.language ?? 'en', { flow, pantry: [...unanswered.values()],
              ...(mayAskDestination && destinationUnclear(cart, lines, source, flow) ? { cartVersion: cart.itemsVersion } : {}) }));
          }
          coveredAtHome.forEach(name => fromHome.add(name));
          operation.ingredients = operation.ingredients.filter(ingredient => !coveredAtHome.has(ingredient.name));
          if (!operation.ingredients.some(ingredient => !ingredient.optional) && coveredAtHome.size) continue;
        }
        updates.push(...operation.ingredients.filter(ingredient => !ingredient.optional).flatMap(rememberBrand));
        operation.ingredients = await applyChosenProduct(context, input.requestText, operation.ingredients.map(item => withRememberedBrand(item, memory)));
      }
      if (operation.op === 'set_constraints') {
        const item = cart.items.find(item => item.id === operation.itemId)!;
        const explicit = operation.constraintEvidence.filter(entry => entry.kind === 'BRAND' && findMention(context.userMessage.text, entry.value));
        if (explicit.length) updates.push(...rememberBrand({ searchTerms: item.searchTerms, constraintEvidence: explicit }));
        else if (item.constraintEvidence.some(entry => entry.kind === 'BRAND' && findMention(context.userMessage.text, entry.value)) &&
          !operation.constraintEvidence.some(entry => entry.kind === 'BRAND') && item.searchTerms[0]) {
          updates.push({ type: 'brand', topic: memoryKey(item.searchTerms[0]), terms: item.searchTerms, evidence: [] });
        }
      }
      operations.push(operation);
    }
    if (!operations.length) {
      if (usedChoice && selected?.selection) {
        context.choiceApplied = true;
        const { button, ...choice } = selected.selection;
        if (context.ownerId) await saveShoppingMemory(context.db, context.ownerId, {
          type: 'choice', topic: selected.menu.topic, kind: selected.menu.kind, choice: { ...choice, ...(ingredients ? { ingredients } : {}) }
        });
      }
      return { data: { fromHome: [...fromHome], addedItemIds: [], message: 'The customer already has the required ingredients. Explain the dish using them.' },
        summary: 'Found the ingredients at home' };
    }
    const addsGroceries = operations.some(operation => operation.op === 'add_recipe' || operation.op === 'add_items');
    if (flow.destination === 'replace' && operations.length === 1 && operations[0]?.op === 'set_budget') {
      context.continuation = { ...flow, replacementBudget: operations[0].budget };
      context.coveredQuotes.push(...quotes);
      return { data: { saved: false, next: 'Add the original shopping list now. The budget will be saved with it.' },
        summary: 'Waiting for the replacement list before changing the budget' };
    }
    if (mayAskDestination && addsGroceries) {
      const newLines = operations.flatMap<NamedLine>(operation => operation.op === 'add_items' ? operation.items
        : operation.op === 'add_recipe' ? operation.ingredients.filter(ingredient => !ingredient.optional) : []);
      if (destinationUnclear(cart, newLines, source, flow)) return ask(cartQuestion(context.language ?? 'en', { ...flow, destination: undefined }, cart.itemsVersion));
      if (flow.destination === 'replace') {
        operations.unshift({ op: 'clear' });
        if (flow.replacementBudget !== undefined) operations.push({ op: 'set_budget', budget: flow.replacementBudget });
      }
    }
    const { cart: next, changes, calculationAffected, addedItemIds } = applyCartOperations(cart, operations);
    context.trace?.('cart.edit.saving', { operations: operations.map(operation => operation.op).join(','), revision: cart.revision });
    if (operations.some(operation => operation.op === 'clear') && context.ownerId) await archiveCart(context.db, context.ownerId, cart);
    const saved = await saveCart(context.db, context.sessionId, cart.revision, mutableFields(next), { group: context.userMessage.id });
    context.coveredQuotes.push(...quotes);
    context.onCartSaved(saved);
    if (addsGroceries) {
      appliedAddition = true;
      context.continuation = { ...flow, destination: 'append', replacementBudget: undefined, itemsVersion: saved.itemsVersion, ...(usedChoice ? { selected: undefined } : {}) };
    }
    if (usedChoice && selected?.selection) {
      const { button, ...choice } = selected.selection;
      context.choiceApplied = true;
      updates.push({ type: 'choice', topic: selected.menu.topic, kind: selected.menu.kind, choice: { ...choice, ...(ingredients ? { ingredients } : {}) } });
    }
    if (context.ownerId) {
      for (const entry of updates) {
        await saveShoppingMemory(context.db, context.ownerId, entry).catch(error => context.trace?.detail('Saving shopping memory failed', error, 'warn'));
      }
    }
    return {
      data: {
        changes,
        ...(fromHome.size ? { fromHome: [...fromHome] } : {}),
        ...(addedItemIds.length ? { addedItemIds } : {}),
        cart: summarizeCartForAgent(saved),
        ...(calculationAffected && saved.items.length ? { next: 'Call optimizeBasket before quoting prices.' } : {})
      },
      summary: changes.join(' ').slice(0, 280)
    };
  }

  /** One small tool per cart action: only the fields that action needs. */
  const cartAction = <S extends z.ZodType>(definition: {
    name: string; op: CartOperationInput['op']; description: string; argsSchema: S; declarationSchema?: z.ZodType; example?: string;
    validationRecovery?: string;
  }) => tool({
    name: definition.name, label: 'Updating your cart', description: definition.description,
    argsSchema: definition.argsSchema, declarationSchema: definition.declarationSchema, example: definition.example,
    validationRecovery: definition.validationRecovery, timeoutMs: 20_000,
    execute: (args, execution) => {
      const input = { op: definition.op, ...(args as object) } as CartOperationInput;
      if ('requestText' in input && !context.clarifiedRequest && needsSweetType(input.requestText)) {
        throw new ValidationError('The customer asked for a category of sweets. Use offerShoppingChoices for different types first, keeping all dietary requirements.');
      }
      if (input.op === 'add_recipe' && !context.clarifiedRequest && !isHeadcountCorrection(context.userMessage.text) &&
          (needsRecipeChoice(input.requestText) || needsRecipeChoice(context.userMessage.text) || COOKING_IDEA.test(context.userMessage.text))) {
        throw new ValidationError('Ask the customer to choose a preparation method first with offerShoppingChoices.');
      }
      return applyOperations([input], execution.siblings);
    }
  });

  return [
    tool({
      name: 'addMealMenu',
      label: 'Combining ingredients across meals',
      description: 'Build a basket for one shared meal with separately served toppings, or for two or more distinct meals. Label each part of a shared meal with servingGroup. List common base ingredients once for everyone. In distinct dishes, use the same name and Hebrew core term for a shared ingredient so amounts can be combined.',
      argsSchema: MealMenuArgsSchema,
      timeoutMs: 20_000,
      execute(args, execution) {
        if (!context.clarifiedRequest && COOKING_IDEA.test(context.userMessage.text)) {
          throw new ValidationError('Offer meal choices before adding the shopping menu.');
        }
        const menu = mealMenu(args);
        return applyOperations([{ op: 'add_recipe', requestText: args.requestText, recipe: {
          dish: args.title, servings: args.servings, servingsSource: args.servingsSource, ingredients: menu.ingredients
        } }], execution.siblings, true, { menu });
      }
    }),

    tool({
      name: 'addTravelBreakfast',
      label: 'Building a breakfast for the road',
      description: 'Build the cart for a breakfast prepared the night before, eaten with one hand on a trip, with a bottled, canned, or cartoned drink that needs no cup. Use this when the customer asks for groceries or delegates the plan. Keep their practical and dietary priorities.',
      argsSchema: TravelBreakfastArgsSchema,
      timeoutMs: 20_000,
      async execute({ requestText, ingredients, eveningPrep, drink, ...plan }, execution) {
        if (ingredients.every(ingredient => ingredient.optional)) {
          throw new ValidationError('Include at least one required food ingredient for the travel breakfast.');
        }
        await assertPortableDrink(drink);
        return applyOperations([{ op: 'add_recipe', requestText, recipe: {
          ...plan, ingredients: [...ingredients, drink], notes: eveningPrep
        } }], execution.siblings, true, { portableDrink: drink });
      }
    }),

    tool({
      name: 'setMoveInBasket',
      label: 'Planning the first day in your apartment',
      description: 'Build the first 24 hours of supplies for a move. Copy exact statements about what the customer already owns and which appliances are present. For a correction, pass their existing move-in plan ID and only the facts that changed.',
      argsSchema: MoveInBasketArgsSchema,
      timeoutMs: 20_000,
      async execute(args, execution) {
        const source = additionSource(context, args.requestText);
        assertUserQuote(source.text, args.requestText, 'Updating the move-in basket');
        const cart = await loadCart();
        const existing = args.planId ? cart.recipePlans.find(plan => plan.id === args.planId && plan.moveIn) : undefined;
        if (args.planId && !existing) throw new ValidationError('Use the ID of the move-in plan in the current cart.');
        const { recipe, updated } = moveInRecipe(args, context.language ?? 'en', existing?.moveIn);
        return applyOperations([{ op: 'add_recipe', requestText: args.requestText, recipe }], execution.siblings, !existing,
          { moveIn: { state: updated, planId: existing?.id } });
      }
    }),

    tool({
      name: 'reviewReceipt',
      label: 'Comparing the order and receipt',
      description: 'Compare the actual receipt against the offers or line prices on the order confirmation. Extract only visible or typed amounts and keep order and receipt separate. If either document is missing, omit it and ask for it. Exclude identifiers other than the actual order number.',
      argsSchema: ReviewReceiptArgsSchema,
      timeoutMs: 10_000,
      async execute(args) {
        assertUserQuote(context.userMessage.text, args.requestText, 'Checking the receipt');
        const review = { ...context.receiptReview };
        if (args.order) review.order = receiptDocument(args.order, context.userMessage.text, Boolean(context.hasPhoto));
        if (args.receipt) review.receipt = receiptDocument(args.receipt, context.userMessage.text, Boolean(context.hasPhoto));
        const result = reviewReceiptMessage(review, context.language ?? 'en');
        return 'answer' in result
          ? { data: { compared: true }, summary: 'Compared receipt charges with the order', answer: result.answer }
          : { data: { needsEvidence: true }, summary: 'Asked for receipt or order evidence',
            clarification: { question: result.question, options: [], receiptReview: review } };
      }
    }),

    tool({
      name: 'compareBasketPromotions',
      label: 'Checking quantity offers',
      description: 'Compare verified quantity offers for the selected priced store basket and ask for approval before increasing any quantity. If the customer supplied example prices and quantities, pass example with their exact evidence.',
      argsSchema: CompareBasketPromotionsArgsSchema,
      timeoutMs: 26_000,
      async execute({ example }, execution) {
        if (waitingFor) return ask(waitingFor);
        const language = context.language ?? 'en';
        // Gemini can copy prices from an earlier answer. Only prices in this message are the customer's
        // own example. Otherwise the request is about the real basket.
        const stated = example && [example.unitPriceIls, example.bundleIls].every(price => mentionsAmount(context.userMessage.text, price));
        if (stated) return { data: { compared: true }, summary: 'Compared the stated prices',
          answer: examplePromotionMessage(example, context.userMessage.text, language) };
        const cart = await loadCart();
        const report = await basketPromotionReport(context.db, cart, context.promotionLookup ?? (async () => null), execution.signal);
        const question = promotionQuestion(report, cart.revision, language);
        if (question) return ask(question);
        return { data: { checked: true }, summary: 'Checked published quantity offers', answer: basketPromotionsMessage(report, language) };
      }
    }),

    tool({
      name: 'compareProduceWaste',
      label: 'Comparing package sizes and leftovers',
      description: 'Preview verified catalog totals for one meal with the smallest suitable produce pack and for two meals sharing one pack. Report the pack weight and estimated grams left in each plan. Use when the customer says they routinely throw away produce. This preview does not edit their cart.',
      argsSchema: CompareProduceWasteArgsSchema,
      timeoutMs: 240_000,
      async execute(args, execution) {
        const source = additionSource(context, args.requestText);
        assertUserQuote(source.text, args.requestText, 'Previewing produce waste');
        const cart = await loadCart();
        const data = await withProgress(context, execution, () => compareProduceWaste(cart, args, source.text, context.pipeline));
        return { data, summary: 'Compared produce packs for one or two meals', answer: produceWasteMessage(data, context.language ?? 'en') };
      }
    }),

    tool({
      name: 'createToppingPoll',
      label: 'Creating a group link',
      description: 'Create a shareable link for a group meal where each guest picks one topping. Supply a shared base and a distinct list of topping choices, with quantities per guest. The host builds the combined cart after voting.',
      argsSchema: CreateToppingPollArgsSchema,
      timeoutMs: 15_000,
      async execute(args) {
        assertUserQuote(context.userMessage.text, args.requestText, 'Creating a topping poll');
        validateToppingPollPlan(args);
        const language = context.language ?? 'en';
        const token = await createToppingPoll(context.db, context.ownerId ?? context.sessionId, language, args);
        return { data: { created: true }, summary: 'Created the group link', answer: groupCopy[language].created,
          attachment: { type: 'toppingPoll', token } };
      }
    }),

    tool({
      name: 'findRememberedProduct',
      label: 'Finding products with photos',
      description: 'Look up a product the customer cannot name, using catalog phrases and clues. Display up to three different products with supplier photos and ask one short question. For a typed or spoken follow-up, use the latest clue and reference the number of the previous photo when specified.',
      argsSchema: FindRememberedProductArgsSchema,
      timeoutMs: 85_000,
      async execute(args, execution) {
        assertUserQuote(context.userMessage.text, args.requestText, 'Identifying a remembered product');
        const clarification = await identifyProduct(context.db, args, context.productIdentification, context.language ?? 'en', execution.signal,
          comparedStoreKeys(await loadCart()));
        return { data: { photos: clarification.productIdentification?.candidates.length }, summary: 'Compared catalog product photos', clarification };
      }
    }),

    tool({
      name: 'offerPhotoMeal',
      label: 'Identifying the dish in the photo',
      description: 'Explain what was visible in the attached dish photo and what remains an assumption. Offer home recipe versions the customer can choose. If the image does not provide enough information, omit options and ask for a clearer photo or a description.',
      argsSchema: PhotoMealArgsSchema,
      timeoutMs: 10_000,
      async execute(args) {
        if (!context.hasPhoto) throw new ValidationError('An attached photo is needed for this tool.');
        if (!context.userMessage.text.includes(args.requestText)) throw new ValidationError('Copy requestText from the customer’s caption.');
        const language = context.language ?? 'en';
        const summary = photoDescription(language, args.dish, args.visible, args.assumptions);
        if (!args.options?.length) {
          return { data: { assessed: true }, summary: 'Asked for clearer dish information', answer: summary + '\n\n' + clearerPhotoMessage(language) };
        }
        assertChoiceLanguage(args.options);
        const clarification = await shoppingChoiceQuestion(context.db, {
          requestText: args.requestText, topic: args.dish.slice(0, 70), kind: 'recipe', options: args.options
        }, context.userMessage.id, language, [], false);
        return { data: { offered: true }, summary: 'Proposed a home version', clarification: {
          ...clarification, question: summary + '\n\n' + clarification.question
        } };
      }
    }),

    tool({
      name: 'restorePreviousCart',
      label: 'Restoring the previous cart',
      description: 'Restore the last nonempty cart archived when starting over, replacing, clearing, or confirming a purchase. Can exclude snacks when the customer explicitly asks. Reprice afterward and check relevant missing products.',
      argsSchema: RestoreCartArgsSchema,
      timeoutMs: 15_000,
      async execute(args) {
        const message = context.userMessage.text;
        if (!context.ownerId || !RESTORE_CART.test(assertUserQuote(message, args.userQuote, 'Restoring a previous cart'))) {
          throw new ValidationError('Restoring requires an explicit request to bring back the last cart.');
        }
        const saved = await previousCart(context.db, context.ownerId, context.sessionId);
        if (!saved) return { data: { restored: false, reason: 'No earlier shopping cart is stored for this shopper.' }, summary: 'No earlier cart found' };
        const cart = await loadCart();
        let restored: Cart = { ...cart, ...saved, itemsVersion: cart.itemsVersion + 1, calculation: null };
        const shouldRemove = REMOVE_SNACKS.test(message) && !KEEP_SNACKS.test(message);
        if (args.excludeSnacksQuote) {
          const quote = assertUserQuote(message, args.excludeSnacksQuote, 'Removing snacks');
          if (!shouldRemove || !REMOVE_SNACKS.test(quote)) throw new ValidationError('Removing snacks needs the customer’s explicit request.');
        }
        const snacks = shouldRemove ? restored.items.filter(isSnack) : [];
        if (snacks.length) restored = applyCartOperations(restored, [{ op: 'remove_items', itemIds: snacks.map(item => item.id) }]).cart;
        await archiveCart(context.db, context.ownerId, cart);
        const next = await saveCart(context.db, context.sessionId, cart.revision, mutableFields(restored), { group: context.userMessage.id });
        context.onCartSaved(next);
        return { data: { restored: true, removed: snacks.map(item => item.product), cart: summarizeCartForAgent(next), next: 'Reprice with optimizeBasket.' }, summary: 'Restored the previous cart' };
      }
    }),

    tool({
      name: 'compareCheaperBasket',
      label: 'Comparing cheaper products',
      description: 'Show price per kg, litre or unit, the exact product substitutions and savings for the same requirements. Preview by default. If the customer explicitly authorizes changes when the total exceeds the budget, pass conditionalQuote after setting that budget.',
      argsSchema: CompareCheaperArgsSchema,
      timeoutMs: 240_000,
      async execute(args, execution) {
        let cart = await loadCart();
        const language = context.language ?? 'en';
        const t = savingsCopy[language];
        if (!cart.items.length) throw new ValidationError('Add the intended groceries before comparing prices.');
        const source = context.clarifiedRequest?.text ?? context.userMessage.text;
        const quote = args.conditionalQuote;
        const conditional = Boolean(quote && cart.budget && /(?:\bif\b|אם|إذا|لو|если)/iu.test(quote) &&
          !/(?:don['’]t|do not|אל תחליף|לא להחליף|בלי להחליף|لا تستبدل|не замен)/iu.test(quote) &&
          /(?:replace|switch|swap|החל[ףפ]|תחלי[ףפ]|להחלי[ףפ]|מחל[יף]|הוזל|استبدل|بدّل|замени|заменить)/iu.test(quote));
        if (quote) {
          assertUserQuote(source, quote, 'Automatic budget substitutions');
          if (!conditional) throw new ValidationError('Set the user’s budget and quote explicit permission to replace products if the price exceeds it.');
        }
        if (!isCalculationFresh(cart)) cart = await withProgress(context, execution, () => calculateAndSave(context));
        const priceCart = { ...cart, budget: null };
        const calculation = !cart.budget && isCalculationFresh(cart) ? cart.calculation!
          : await withProgress(context, execution, () => context.pipeline.calculate(priceCart));
        const compare = compareCheaperBasket(priceCart, calculation, false);
        const budgetCompare = conditional ? compareCheaperBasket({ ...priceCart, budget: cart.budget }, calculation, true) : null;
        const proposal = conditional ? budgetCompare : compare;
        const renderAnswer = (answer: string): ToolResult => ({ answer, data: { checked: true }, summary: 'Compared verified prices' });
        const shown = selectBasket({ ...priceCart, calculation }).basket;
        if (!proposal) {
          const status = cart.budget && shown ? `\n\n${fitsBudget(shown.totalPriceIls, cart.budget) ? t.within : t.above} · ${formatIls(shown.totalPriceIls, language)}` : '';
          return renderAnswer(t.none + status);
        }
        if (conditional && fitsBudget(proposal.before.totalPriceIls, cart.budget)) {
          return renderAnswer(`${t.within} · ${formatIls(proposal.before.totalPriceIls, language)}. ${t.catalog}`);
        }
        const eligible = fitsBudget(proposal.after.totalPriceIls, cart.budget);
        const approved = context.savingsApproval?.revision === cart.revision && context.savingsApproval.offerKey === proposal.offerKey;
        const shouldApply = eligible && (approved || (conditional && !fitsBudget(proposal.before.totalPriceIls, cart.budget)));
        if (shouldApply) {
          const next = applyCartOperations(cart, [{ op: 'set_mode', mode: 'cheapest' }]).cart;
          const calculated = await withProgress(context, execution, () => context.pipeline.calculate(next));
          const result = selectBasket({ ...next, calculation: calculated }).basket;
          if (!result || !calculated.verification.passed || !sameBasketOffer(result, proposal.after)) {
            throw new ValidationError('The prices or products changed while checking the substitutions. Compare again before applying.');
          }
          const saved = await saveCart(context.db, context.sessionId, cart.revision, { ...mutableFields(next), calculation: calculated }, { group: context.userMessage.id });
          context.onCartSaved(saved);
          return renderAnswer(savingsMessage(proposal, language, true, false));
        }
        const message = savingsMessage(proposal, language, false, !eligible);
        if (!eligible || conditional) return renderAnswer(message);
        return { data: { offered: true }, summary: 'Compared verified prices', clarification: {
          question: message, options: [t.apply, t.keep], savings: { revision: cart.revision, offerKey: proposal.offerKey }
        } };
      }
    }),

    tool({
      name: 'findStockAlternatives',
      label: 'Finding alternatives for missing products',
      description: 'After pricing a restored or current cart, find alternatives for products explicitly out of stock on the supplier page, or products with no catalog match. Preserve required attributes and show whether each alternative has confirmed website stock. Does not change the cart.',
      argsSchema: EmptyArgsSchema,
      timeoutMs: 60_000,
      async execute(_args, execution) {
        let cart = await loadCart();
        if (cart.items.length && !isCalculationFresh(cart)) cart = await withProgress(context, execution, () => calculateAndSave(context));
        const data = await stockAlternatives(context.db, cart);
        return { data, summary: data.needs.length ? 'Found alternatives for missing products' : 'Checked for missing products' };
      }
    }),

    tool({
      name: 'getCurrentCart',
      label: 'Looking at your cart',
      description: 'Read the authoritative cart from MongoDB: items with ids, quantities, requirements, preferences, mode and the verified calculation status.',
      argsSchema: EmptyArgsSchema,
      timeoutMs: 15_000,
      async execute() {
        const cart = await loadCart();
        return { data: summarizeCartForAgent(cart), summary: `${cart.items.length} item(s) in the cart` };
      }
    }),

    // The batched form of the cart tools below. Gemini is not offered it (its one flat schema made
    // the model misplace fields), but scripted tests and recorded conversations still call it.
    tool({
      name: 'updateCart',
      label: 'Updating your cart',
      description: 'Apply several cart operations together: add_items, add_recipe, resize_plan, remove_items, set_quantity, set_constraints, set_search_terms, replace_product, reset_product, set_mode, set_budget, select_store, set_stores, clear.',
      argsSchema: UpdateCartArgsSchema,
      declarationSchema: UpdateCartDeclarationSchema,
      hidden: true,
      timeoutMs: 20_000,
      execute: (args, execution) => applyOperations(args.operations, execution.siblings, false)
    }),

    cartAction({
      name: 'addItems', op: 'add_items',
      description: 'Add specific groceries the customer named in the latest message. Preserve stated purchase quantities. Use addRecipe when the customer delegates product selection or asks you to estimate how much to buy.',
      validationRecovery: 'For a named list, correct addItems. Quote just the list sentence with all amounts and qualifiers. Keep dietary claims in constraintEvidence. For an unstated quantity use amount 0 and unit unspecified. Only if the customer asked you to choose products or estimate amounts, switch to addRecipe. Record any headcount as servings and estimate the purchase amounts separately.',
      argsSchema: AddItemsInputSchema, declarationSchema: AddItemsArgsSchema,
      example: JSON.stringify({ requestText: '2 liters of 3% milk and bread', items: [
        { sourceText: '2 liters of 3% milk', product: 'milk', coreSearchTerm: 'חלב',
          constraintEvidence: [{ type: 'REQUIREMENT', kind: 'OTHER', sourceText: '3%' }], quantity: { amount: 2, unit: 'l' } },
        { sourceText: 'bread', product: 'bread', coreSearchTerm: 'לחם', quantity: { amount: 0, unit: 'unspecified' } }
      ] })
    }),
    cartAction({
      name: 'addRecipe', op: 'add_recipe',
      description: 'Start a new shopping plan for a meal, group, occasion or delegated shopping choice. Keep the headcount in servings, calculate the amounts to buy separately, preserve the customer’s requirements, and explain estimates. Then call optimizeBasket.',
      validationRecovery: 'Fix the error before trying again. Use resizeShoppingPlan for a headcount correction to an existing plan. Ask for clarification when the plan or a required detail is unclear.',
      argsSchema: AddRecipeInputSchema, declarationSchema: AddRecipeArgsSchema,
      example: JSON.stringify({ requestText: 'make salad for 4 people', recipe: {
        dish: 'salad', servings: 4, servingsSource: 'EXPLICIT', ingredients: [
          { name: 'tomatoes', coreSearchTerm: 'עגבניות', quantity: { amount: 500, unit: 'g' } },
          { name: 'cucumbers', coreSearchTerm: 'מלפפונים', quantity: { amount: 500, unit: 'g' } }
        ]
      } })
    }),
    cartAction({
      name: 'resizeShoppingPlan', op: 'resize_plan',
      description: 'Adjust the headcount and quantities of an existing shopping plan when the customer corrects its size. Use the plan ID and item IDs already in the cart. Keep the existing products and requirements. Then call optimizeBasket.',
      argsSchema: ResizeShoppingPlanArgsSchema,
      validationRecovery: 'Use the existing plan ID and all of its current item IDs. Quote the customer’s new headcount, or ask for clarification if the plan or count is unclear.'
    }),
    cartAction({
      name: 'removeItems', op: 'remove_items',
      description: 'Remove cart items, by the itemId values in the current cart.', argsSchema: RemoveItemsArgsSchema
    }),
    cartAction({
      name: 'setQuantity', op: 'set_quantity',
      description: 'Change the amount of one cart item ("make it 2 liters").', argsSchema: SetQuantityArgsSchema
    }),
    cartAction({
      name: 'setConstraints', op: 'set_constraints',
      description: 'Replace one item\'s complete list of requirements and preferences ("only Tnuva", "preferably 3%"). Keep its other constraints.',
      argsSchema: SetConstraintsArgsSchema
    }),
    cartAction({
      name: 'setSearchTerms', op: 'set_search_terms',
      description: 'Give one item better Hebrew catalog search terms when it has no candidates or no confirmed matches.',
      argsSchema: SetSearchTermsArgsSchema
    }),
    cartAction({
      name: 'replaceProduct', op: 'replace_product',
      description: 'Replace a cart item with the specific catalog product the customer chose. Use the product id returned by searchProducts.',
      argsSchema: ReplaceProductArgsSchema
    }),
    cartAction({
      name: 'resetProduct', op: 'reset_product',
      description: 'Undo a product replacement so SmartCart can choose a catalog product for the original request.',
      argsSchema: ResetProductArgsSchema
    }),
    cartAction({
      name: 'setShoppingMode', op: 'set_mode',
      description: 'Choose how baskets are compared: cheapest (default, "make it cheaper") or preferences-first.',
      argsSchema: SetModeArgsSchema
    }),
    cartAction({
      name: 'setBudget', op: 'set_budget',
      description: 'Set the maximum basket total in shekels, or omit budgetIls to remove the budget.', argsSchema: SetBudgetArgsSchema
    }),
    cartAction({
      name: 'selectStore', op: 'select_store',
      description: 'Show a store from compareStores, use "split" to buy from several stores, or use "" for the recommended store.',
      argsSchema: SelectStoreArgsSchema
    }),
    cartAction({
      name: 'setComparedStores', op: 'set_stores',
      description: 'Choose which 1 to 4 stores are compared, when the customer adds, drops or switches stores. Pass the complete new list. Then call optimizeBasket.',
      argsSchema: SetComparedStoresArgsSchema
    }),
    cartAction({
      name: 'clearCart', op: 'clear', description: 'Empty the cart.', argsSchema: ClearCartArgsSchema
    }),

    tool({
      name: 'searchProducts',
      label: 'Searching the stores',
      description: 'Search the MongoDB catalog. With itemIds, run full-recall retrieval for cart items using their stored Hebrew search terms and report candidate counts per store. With query, explore the catalog with free Hebrew phrases (returns up to 15 products with prices).',
      argsSchema: SearchProductsArgsSchema,
      declarationSchema: SearchProductsDeclarationSchema,
      timeoutMs: 30_000,
      async execute(args, toolContext) {
        const results: Record<string, unknown> = {};
        let summary = '';
        const cart = await loadCart();
        const storeKeys = comparedStoreKeys(cart);
        if (args.itemIds?.length) {
          const items = itemsById(cart, args.itemIds);
          const outcomes = await withProgress(context, toolContext, () => Promise.all(items.map(item => context.pipeline.search(item, storeKeys))));
          results.items = items.map((item, index) => {
            const outcome = outcomes[index]!;
            return {
              itemId: item.id,
              product: item.product,
              searchTerms: outcome.terms,
              candidates: outcome.candidates.length,
              perStore: outcome.perStore,
              examples: outcome.candidates.slice(0, 6).map(record => `${record.name} (₪${record.pricing.listedPriceIls})`)
            };
          });
          summary = items.map((item, index) => `${item.product}: ${outcomes[index]!.totalMatched} possible matches`).join(', ');
        }
        if (args.query?.length) {
          context.trace?.('catalog.query.started', { phrases: args.query.length });
          const queryStarted = Date.now();
          const found = await exploreProducts(context.db, args.query, { storeKeys: args.storeKeys ?? storeKeys });
          context.trace?.('catalog.query.completed', { totalMatches: found.totalMatched, returned: found.results.length, durationMs: Date.now() - queryStarted });
          results.query = { phrases: args.query, totalMatched: found.totalMatched, results: found.results };
          summary = [summary, `"${args.query.join(', ')}": ${found.totalMatched} products`].filter(Boolean).join('; ');
        }
        return { data: results, summary };
      }
    }),

    tool({
      name: 'matchProducts',
      label: 'Checking each product',
      description: 'Classify the search candidates of cart items as MATCH, NO_MATCH or UNCERTAIN. Gemini checks product identity and each mandatory requirement; backend code verifies the evidence against catalog data. Unverified requirements are never treated as satisfied.',
      argsSchema: ItemIdsArgsSchema,
      timeoutMs: 180_000,
      async execute(args, toolContext) {
        const cart = await loadCart();
        const items = itemsById(cart, args.itemIds);
        const outcomes = await withProgress(context, toolContext, () => Promise.all(items.map(item => context.pipeline.match(item, comparedStoreKeys(cart)))));
        const data = items.map((item, index) => {
          const { search, match } = outcomes[index]!;
          return {
            itemId: item.id,
            product: item.product,
            requirements: item.requirements,
            candidates: search.candidates.length,
            matched: match.results.matches.length,
            uncertain: match.results.uncertain.length,
            rejected: match.results.rejected.length,
            cachedDecisions: match.cachedDecisions,
            matchedExamples: match.results.matches.slice(0, 5).map(row => `${row.product.name}${row.preferencesMet.length ? ` [prefers: ${row.preferencesMet.join(', ')}]` : ''}`),
            uncertainExamples: match.results.uncertain.slice(0, 3).map(row => `${row.product.name}: ${row.reason}`)
          };
        });
        return { data: { items: data }, summary: data.map(row => `${row.product}: ${row.matched} matched`).join(', ') };
      }
    }),

    tool({
      name: 'calculatePurchaseOptions',
      label: 'Working out package sizes',
      description: 'For matched products, calculate whole package counts, unit conversions, totals and extra quantity per store. Weighted offers are reported only as unverified estimates.',
      argsSchema: ItemIdsArgsSchema,
      timeoutMs: 180_000,
      async execute(args, toolContext) {
        const cart = await loadCart();
        const items = itemsById(cart, args.itemIds);
        const results = await withProgress(context, toolContext, async () => {
          const rows = [];
          for (const item of items) rows.push({ item, ...(await context.pipeline.options(cart, item)) });
          return rows;
        });
        const data = results.map(({ item, options }) => ({
          itemId: item.id, product: item.product, requested: formatQuantity(item.quantity), ...summarizeItemOptions(options)
        }));
        return { data: { items: data }, summary: data.map(row => `${row.product}: ${row.stores.length} store(s)`).join(', ') };
      }
    }),

    tool({
      name: 'optimizeBasket',
      label: 'Finding the best basket',
      description: 'Build complete single-store baskets for the whole cart in cheapest and preferences-first modes, verify them against MongoDB and save the result. Runs any missing search, matching and pricing stages automatically. The recommendation follows the cart mode.',
      argsSchema: EmptyArgsSchema,
      timeoutMs: 240_000,
      async execute(_args, toolContext) {
        const saved = await withProgress(context, toolContext, () => calculateAndSave(context));
        if (!saved.items.length) return { data: { status: 'EMPTY' }, summary: 'The cart is empty' };
        const summary = summarizeCalculationForAgent(saved);
        const { parts, split } = shownBaskets(saved);
        const shown = parts[0];
        return {
          data: summary,
          summary: split ? `Split between ${split.storeCount} stores: ₪${split.totalPriceIls} (${modeLabel(saved.mode)})`
            : shown ? `${storeName(shown.storeKey)}: ₪${shown.totalPriceIls} (${modeLabel(saved.mode)})`
              : saved.calculation?.status === 'VERIFICATION_FAILED' ? 'Verification failed' : 'No complete basket in any single store'
        };
      }
    }),

    tool({
      name: 'compareStores',
      label: 'Comparing stores',
      description: 'Compare the verified baskets of the compared stores: complete totals, which products each store is missing, what it charges for the rest, and a fair price for only the products all of them have.',
      argsSchema: EmptyArgsSchema,
      timeoutMs: 15_000,
      async execute() {
        const cart = await loadCart();
        if (!isCalculationFresh(cart)) throw new ValidationError('There are no verified store comparisons for the current cart.');
        const summary = summarizeCalculationForAgent(cart) as Record<string, unknown>;
        return {
          data: { stores: summary.stores, fairComparison: summary.fairComparison, alternatives: summary.alternatives, splitBetweenStores: summary.splitBetweenStores, note: summary.note },
          summary: 'Store comparison ready'
        };
      }
    }),

    tool({
      name: 'offerBasketTransfer',
      label: 'Preparing the move to the store',
      description: 'Show the customer a one-click button that opens the current basket on the store\'s own site with its products in it. Use it whenever they want to move, send or order the basket at the store, or ask whether you can.',
      argsSchema: OfferBasketTransferArgsSchema,
      timeoutMs: 15_000,
      async execute(args) {
        const cart = await loadCart();
        if (!cart.items.length) throw new ValidationError('The cart is empty, so there is nothing to move to a store yet.');
        const { status, basket } = toCartView(cart);
        if (status === 'NEEDS_CALCULATION') throw new ValidationError('Prices are not up to date. Call optimizeBasket, then offerBasketTransfer again.');
        if (status !== 'COMPLETE' || !basket) throw new ValidationError('There is no complete verified basket to move. Tell the customer which items are missing and offer the ways out.');
        if (args.storeKey && !basket.parts.some(part => part.storeKey === args.storeKey)) {
          throw new ValidationError(`The current basket is for ${basket.storeName}. Call selectStore with the store the customer named, then offerBasketTransfer again.`);
        }
        const parts = basket.parts.filter(part => part.basketLink?.available);
        if (!parts.length) throw new ValidationError('The one-click move is not available for this store right now. Say so, and that the products are listed in the cart panel.');
        return { data: { offered: true }, summary: 'The transfer button is ready', answer: transferMessage(parts, context.language ?? 'en'),
          attachment: { type: 'basketTransfer' } };
      }
    }),

    tool({
      name: 'explainRecommendation',
      label: 'Explaining my choice',
      description: 'Explain the verified selection with facts only: why each product qualified (requirement evidence), preferences met or missed, package math, prices, and why this store was chosen under the active mode.',
      argsSchema: ExplainArgsSchema,
      timeoutMs: 15_000,
      async execute(args) {
        const cart = await loadCart();
        if (!isCalculationFresh(cart) || !cart.calculation) throw new ValidationError('There is no verified recommendation for the current cart.');
        const { calculation } = cart;
        const { parts, split, isRecommended } = shownBaskets(cart);
        const basket = split ? null : parts[0] ?? null;
        const result = calculation.result;
        const lines = parts.flatMap(part => part.items.map(line => ({ line, storeKey: part.storeKey })))
          .filter(({ line }) => !args.itemId || calculation.itemIds[line.itemIndex] === args.itemId)
          .map(({ line, storeKey }) => ({
            item: line.item,
            store: storeName(storeKey),
            requested: formatQuantity(line.requestedQuantity),
            purchased: `${line.purchasedQuantity.amount} ${line.purchasedQuantity.unit}`,
            extraBought: line.overbuy && line.overbuy.amount > 0 ? `${line.overbuy.amount} ${line.overbuy.unit}` : null,
            priceIls: line.totalPriceIls,
            preferencesMet: line.preferencesSatisfied,
            preferencesMissed: line.preferencesMissed,
            products: line.products.map(product => ({
              name: product.productName,
              packages: product.package.isWeighted
                ? `about ${product.package.quantity} ${product.package.unit}, sold by weight (estimated price; the store weighs it)`
                : `${product.packageCount} × ${product.package.quantity} ${product.package.unit}`,
              unitPriceIls: product.listedUnitPriceIls,
              ...(product.regularLinePriceIls ? { regularPriceIls: product.regularLinePriceIls, sale: saleText(product) } : {}),
              requirementEvidence: product.requirementChecks.map(check => `${check.requirement}: ${check.result} (${check.evidenceSource}: ${check.evidence || 'none'})`),
              packageEvidence: product.packageInterpretation.reason
            }))
          }));
        const diagnostics = calculation.itemDiagnostics.filter(entry => !args.itemId || entry.itemId === args.itemId);
        return {
          data: {
            store: split ? `split between ${split.stores.map(part => storeName(part.storeKey)).join(' and ')} (the customer chose this)` : basket ? storeName(basket.storeKey) : null,
            totalIls: split?.totalPriceIls ?? basket?.totalPriceIls ?? null,
            isRecommended,
            modeRule: calculation.mode === 'cheapest'
              ? 'Cheapest: the lowest complete single-store total.' : 'Preferences first: the most satisfied preferences, then the lowest price.',
            productRule: 'Each item uses one product. Different products are combined only when no single product fits the requested quantity range.',
            otherStores: result.storeComparisons.filter(store => store.storeKey !== basket?.storeKey)
              .map(store => ({ store: storeName(store.storeKey), cheapestIls: store.cheapest.totalPriceIls, preferencesFirstIls: store.preferencesFirst.totalPriceIls })),
            incompleteStores: result.excludedStores.map(store => ({ store: storeName(store.storeKey), missing: store.missingItems.map(item => item.product) })),
            lines,
            candidates: diagnostics.map(entry => ({ product: entry.product, candidates: entry.candidates, matched: entry.matched, uncertain: entry.uncertain, rejected: entry.rejected, uncertainExamples: entry.uncertainExamples })),
            verification: calculation.verification.passed ? 'passed' : calculation.verification.failures.slice(0, 3)
          },
          summary: split ? `Explained the split basket at ₪${split.totalPriceIls}` : basket ? `Explained ${storeName(basket.storeKey)} at ₪${basket.totalPriceIls}` : 'No basket to explain'
        };
      }
    }),

    tool({
      name: 'rememberPantryItems',
      label: 'Saving ingredients at home',
      description: 'Record only products the customer explicitly says they have, bought, or have run out of. Never infer purchases from cart contents.',
      argsSchema: RememberPantryArgsSchema,
      timeoutMs: 10_000,
      async execute(args) {
        const source = additionSource(context, args.userQuote);
        assertUserQuote(source.text, args.userQuote, 'Ingredients at home');
        const bought = PURCHASED.test(args.userQuote);
        const missing = USED_UP.test(args.userQuote);
        if (!context.ownerId || (args.inStock ? missing || !(bought || AT_HOME.test(args.userQuote)) : !missing)) {
          throw new ValidationError('Use the customer’s own statement that they have, bought, or have run out of these products.');
        }
        const entries = args.items.map(item => {
          const product = findMention(args.userQuote, item.name)
            ?? (findMention(args.userQuote, `ו${item.name}`) ?? findMention(args.userQuote, `و${item.name}`))?.slice(1);
          if (!product) throw new ValidationError('Copy each pantry item from the same customer clause.');
          const terms = validateSearchTerms([item.coreSearchTerm]);
          return { type: 'pantry' as const, topic: memoryKey(terms[0]!), product, terms, source: bought ? 'purchase' as const : 'home' as const,
            confirmedFor: source.id, recordedAt: new Date().toISOString(), inStock: args.inStock };
        });
        if (new Set(entries.map(entry => entry.topic)).size !== entries.length) {
          throw new ValidationError('Each pantry item needs its own exact product type.');
        }
        await Promise.all(entries.map(entry => saveShoppingMemory(context.db, context.ownerId!, entry)));
        context.memory?.unshift(...entries);
        return { data: { saved: entries.map(entry => entry.product), inStock: args.inStock }, summary: 'Saved ingredients at home' };
      }
    }),

    tool({
      name: 'rememberBrandPreference',
      label: 'Saving your brand preference',
      description: 'Save a lasting brand preference that the customer explicitly states for a particular product type. Use it for preference-only messages, with no changes to the cart.',
      argsSchema: RememberBrandArgsSchema,
      timeoutMs: 10_000,
      async execute(args) {
        const message = context.userMessage.text;
        assertUserQuote(message, args.productQuote, 'A saved brand preference');
        const brand = findMention(message, args.brand);
        if (!brand) throw new ValidationError('Copy the brand from the customer’s own words.');
        const brandWording = message.replace(/(?<!\p{L})(?:not only|לא רק|ليس فقط|не только)(?!\p{L})/giu, '');
        const strict = /(?<!\p{L})(?:only|exclusively|רק|בלבד|فقط|حصراً|только|исключительно)(?!\p{L})/iu.test(brandWording);
        if (strict !== (args.type === 'REQUIREMENT')) throw new ValidationError('Save as required only when the customer used exclusive wording such as “only”.');
        const [entry] = rememberBrand({ searchTerms: validateSearchTerms([args.coreSearchTerm]), constraintEvidence: [
          { value: brand, sourceText: brand, type: args.type, kind: 'BRAND' }
        ] });
        if (!entry || !context.ownerId) throw new ValidationError('A specific catalog product type is needed to save a brand preference.');
        await saveShoppingMemory(context.db, context.ownerId, entry);
        context.memory?.unshift(entry);
        return { data: { saved: true, product: args.productQuote, brand, type: args.type }, summary: 'Saved a brand preference' };
      }
    }),

    tool({
      name: 'offerShoppingChoices',
      label: 'Asking you a question',
      description: 'Offer two to four preparations or product choices before adding anything for an open-ended request. If the topic has a saved choice, the same message also lets the customer repeat it. For recipes it asks what is already at home too.',
      argsSchema: ShoppingChoicesArgsSchema,
      timeoutMs: 10_000,
      async execute(args) {
        if (waitingFor) return ask(waitingFor);
        const selected = context.shoppingChoice;
        const menu = selected && !selected.selection ? selected.menu : undefined;
        if (menu && (memoryKey(args.topic) !== menu.topic || args.kind !== menu.kind)) {
          throw new ValidationError('Offer alternatives for the same topic and kind as the last shopping choice.');
        }
        const requestText = menu?.requestText ?? args.requestText;
        const source = additionSource(context, requestText);
        if (!source.text.includes(requestText)) throw new ValidationError('Copy requestText from the customer’s original request.');
        assertChoiceLanguage(args.options);
        const clarification = await shoppingChoiceQuestion(context.db, { ...args, requestText }, source.id, context.language ?? 'en',
          context.memory ?? [], Boolean(menu));
        const flow = continuation(source.id);
        if (context.continuation) clarification.continuation = flow;
        const choices = clarification.shopping?.options ?? [];
        if (!choices.some(choice => choice.ingredients?.length)) return { data: { asked: true }, summary: 'Offered shopping choices', clarification };
        // What each option needs is known, so its follow-up questions are asked now too.
        const pantry = new Map<string, PantryCheck>();
        const lines: NamedLine[] = [];
        // What was at home before may not meet a requirement stated this time.
        const stockCounts = !requiredQualifiersIn(requestText).length;
        const uses = choices.map(({ ingredients }) => ingredients?.length ? ingredients.flatMap(ingredient => {
          const stocked = stockCounts ? pantryMatch({ ...ingredient, requirements: [] }, context.memory ?? []) : undefined;
          const atHome = stocked && (stocked.confirmedFor === source.id || flow.pantryAnswers?.[stocked.topic]);
          if (!atHome) lines.push(ingredient);
          if (!stocked || atHome !== undefined || flow.pantryAsked) return [];
          pantry.set(stocked.topic, { topic: stocked.topic, product: stocked.product });
          return [stocked.topic];
        }) : undefined);
        const cart = await loadCart();
        return { data: { asked: true }, summary: 'Offered shopping choices', clarification: detailsQuestion(context.language ?? 'en', {
          flow, pantry: [...pantry.values()], choice: clarification, uses,
          ...(cart.items.length && !appliedAddition && destinationUnclear(cart, lines, source, flow) ? { cartVersion: cart.itemsVersion } : {})
        }) };
      }
    }),

    tool({
      name: 'requestClarification',
      label: 'Asking you a question',
      description: 'Ask the customer for what is missing and stop. When several details are missing, ask for all of them in this one message, never one at a time. Use it for vague requests ("something tasty") with 3-4 concrete product options, or when a needed detail is missing and no sensible default exists.',
      argsSchema: ClarificationArgsSchema,
      timeoutMs: 5_000,
      async execute(args) {
        // The instructions already forbid "Which type of chicken?" for "I want chicken", but Gemini
        // still asks it now and then. A question about items already in the cart stays allowed.
        if (asksWhichVersion(args.question, context.userMessage.text)) {
          const cart = await loadCart();
          if (!cart.items.some(item => findMention(args.question, item.product))) {
            throw new ValidationError('The customer named a product, so do not ask which type, kind, brand, size or flavor they want. ' +
              'Add it as named with addItems and then call optimizeBasket; matching chooses among the catalog\'s versions. Ask only about a vague request.');
          }
        }
        const options = (args.options ?? []).map(option => withLocalizedStores(messages[context.language ?? 'en'], option));
        return { data: { asked: true }, summary: 'Asked a clarifying question', clarification: { question: args.question, options } };
      }
    }),

    // Offered only while questions that were asked together are open and the reply was in free words.
    ...(context.openDetails ? [tool({
      name: 'answerShoppingQuestions',
      label: 'Reading your answers',
      description: 'Record the customer’s answers to your previous questions about products at home, the last choice and the cart. Call it first when the latest message answers any of them, then continue the original request. Do not call it for an unrelated request.',
      argsSchema: ShoppingAnswersArgsSchema,
      timeoutMs: 5_000,
      async execute(args) {
        const open = context.openDetails;
        if (!open) throw new ValidationError('These answers were already recorded. Continue the original request.');
        const count = open.pending.pantryItems?.length ?? 0;
        if (args.atHome?.some(number => number > count)) throw new ValidationError(`Use product numbers between 1 and ${count}.`);
        if (args.atHome === undefined && !args.cart && args.choice === undefined) {
          throw new ValidationError('Record at least one answer the customer actually gave.');
        }
        const menu = open.pending.shopping;
        const choices = menu ? menu.options.length + (menu.differentButton ? 1 : 0) : 0;
        if (args.choice !== undefined && args.choice > choices) {
          throw new ValidationError(choices ? `Use choice numbers between 1 and ${choices}.` : 'No choice was offered, so omit choice.');
        }
        const decided = applyDetails(open.pending, {
          atHome: args.atHome?.map(number => number - 1), cart: args.cart,
          choice: args.choice === undefined ? undefined : args.choice > menu!.options.length ? null : args.choice - 1
        });
        if (!decided) throw new ValidationError('There is no open question to answer.');
        context.openDetails = undefined;
        if (decided === 'keep') {
          return { data: { kept: true }, answer: keptCartMessage(context.language ?? 'en'), summary: 'Kept the current cart' };
        }
        context.clarifiedRequest = { ...open.request, confirmed: true };
        context.continuation = decided.flow;
        context.shoppingChoice = decided.shoppingChoice;
        if (context.ownerId) await savePantryAnswers(context.db, context.ownerId, context.memory ?? [], decided.flow.pantryAnswers);
        return { data: { recorded: true, requestText: open.request.text, next: menu && !decided.shoppingChoice
          ? 'The customer has not picked an option yet. Call offerShoppingChoices again with the same options.'
          : 'Continue the original request now with these answers. Do not ask about them again.' },
          summary: 'Recorded your answers' };
      }
    })] : [])
  ];
}
