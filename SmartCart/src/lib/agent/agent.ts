import type { Content } from '@google/genai';
import type { Db } from 'mongodb';
import type { CallModel } from '@engine/smartcart-matcher.mjs';
import { countRecentRuns, createAgentRun, finishAgentRun } from '@/lib/db/agent-runs.repository';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { acquireRunLock, appendMessages, getSession, newId, releaseRunLock, updateSessionState } from '@/lib/db/sessions.repository';
import { findStores } from '@/lib/db/stores.repository';
import { listShoppingMemory, savePantryAnswers } from '@/lib/db/shopping-memory.repository';
import { withDeadline } from '@/lib/shared/deadline';
import { AppError, ConflictError, errorMessage, RateLimitError, toPublicError, UnauthorizedError, ValidationError } from '@/lib/shared/errors';
import type { AgentToolSummary, Cart, ChatAttachment, ChatMessage, ShoppingContinuation, ShoppingSession } from '@/lib/shared/types';
import type { MealPhoto } from '@/lib/shared/meal-photo';
import { summarizeCalculationForAgent, toCartView } from '@/lib/shopping/cart-view';
import { listCoverage } from '@/lib/shopping/list-coverage';
import { availableSplit, isCalculationFresh, shownBaskets } from '@/lib/shopping/optimizer';
import { CartPipeline, type PipelineProgress } from '@/lib/shopping/pipeline';
import type { AgentEventSink } from '@/lib/agent/events';
import type { AgentModel, TokenUsage } from '@/lib/agent/gemini';
import { runAgentLoop, type LoopLimits, type LoopOutcome } from '@/lib/agent/loop';
import { buildSystemInstruction } from '@/lib/agent/prompts';
import { answerProblems, withoutPriceExamples, type AnswerProblem } from '@/lib/agent/answer-check';
import { readShoppingChoice, type ShoppingChoiceReply } from '@/lib/agent/shopping-choices';
import { cartQuestion, keptCartMessage, readConfirmation } from '@/lib/agent/shopping-continuation';
import { applyDetails, readDetails } from '@/lib/agent/shopping-details';
import { readSavingsAnswer, savingsCopy } from '@/lib/agent/savings-message';
import { calculateAndSave, CART_TOOL_NAMES, createShoppingTools, type ShoppingToolContext } from '@/lib/agent/tools';
import { storeDisplayName } from '@/lib/catalog/normalize';
import { conversationLanguage, detectLanguage, LANGUAGE_NAMES, type Language } from '@/lib/i18n/language';
import { localizedStore, withLocalizedStores } from '@/lib/i18n/display';
import { messages } from '@/lib/i18n/messages';
import { formatQuantity } from '@/lib/shopping/cart-ops';
import { formatDuration, type TerminalTrace } from '@/lib/server/terminal-trace';
import { RECEIPT_REQUEST } from '@/lib/shopping/receipt-review';
import { basketPromotionReport, basketPromotionsMessage, newOffers, type PromotionLookup } from '@/lib/shopping/basket-promotions';
import { applyQuantityPromotions, isPromotionButton, promotionAppliedMessage, promotionCopy, promotionQuestion, readPromotionAnswer } from '@/lib/agent/quantity-promotion';
import { MAX_MESSAGE_CHARS } from '@/lib/agent/schemas';

export { MAX_MESSAGE_CHARS };
const HISTORY_MESSAGES = 12;
const RUN_LOCK_MS = 6 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_RUNS = 20;

export interface RunAgentOptions {
  db: Db;
  sessionId: string;
  message: string;
  photo?: MealPhoto;
  model: AgentModel;
  matcher: { callModel: CallModel | null; model: string };
  emit: AgentEventSink;
  trace?: TerminalTrace;
  signal: AbortSignal;
  limits?: Partial<LoopLimits>;
  promotionLookup?: PromotionLookup;
  /** Receives work that may outlive the reply, so a serverless host can keep running until it ends. */
  defer?: (work: Promise<unknown>) => void;
  now?: () => Date;
  /** The customer spoke this message. */
  via?: 'voice';
  /**
   * The reply language when the message's words may not show it: the language the voice model
   * heard, or the chat's language for a suggestion button's English text. Otherwise detected.
   */
  language?: Language;
  /** The message that supplied the button or form. Typed and spoken answers omit this. */
  replyTo?: string;
}

export interface RunAgentResult {
  runId: string;
  status: LoopOutcome['status'];
  message: ChatMessage;
}

const storeName = (storeKey: string) => {
  const [retailer = storeKey, , , storeId = ''] = storeKey.split(':');
  return storeDisplayName(retailer, storeId);
};

interface SummaryText {
  empty: string;
  /** The customer asked for something, but no cart change worked (invalid or malformed tool calls). */
  notDone: string;
  replacementFailed: string;
  quantityQuestion: string;
  requirementQuestion: string;
  planQuestion: string;
  resizeNotDone: string;
  /** No tool ran and Gemini gave no answer. */
  notUnderstood: string;
  failed: (message: string, code: string) => string;
  cancelled: string;
  stale: string;
  notPriced: string;
  unverified: string;
  noBasket: (missing: string[]) => string;
  overBudget: (totalIls: number, budgetIls: number) => string;
  /** What one store has from the list, its price, and what it lacks. */
  partial: (store: string, totalIls: number, has: number, count: number, missing: string[]) => string;
  all: (store: string, totalIls: number, count: number) => string;
  /** The stores' prices for only the products that all of them have. */
  sameProducts: (count: number, totals: string[]) => string;
  /** No price list matched the product, which says nothing about stock. */
  notIdentified: (product: string, closest: string[]) => string;
  substitutions: string;
  splitOffer: (count: number, total: number) => string;
  split: (count: number, total: number) => string;
  basket: (store: string, totalIls: number, items: number, met: number, possible: number) => string;
  prices: string;
}

const SUMMARY_TEXT: Record<Language, SummaryText> = {
  en: {
    empty: 'Your cart is empty. Tell me what you would like to buy.',
    notDone: 'I couldn’t add the requested groceries.',
    replacementFailed: 'I couldn’t prepare the new list. Your previous list is still in the cart.',
    quantityQuestion: 'What quantity and unit should I use?',
    requirementQuestion: 'Which product requirements are essential for you?',
    planQuestion: 'Which groceries should I include in the plan?',
    resizeNotDone: 'I couldn’t resize the shopping plan. The cart still has the existing quantities.',
    notUnderstood: 'Sorry, I did not catch that. What would you like to buy?',
    failed: message => `Sorry, I could not complete that: ${message}`,
    cancelled: 'The request was cancelled.',
    stale: 'I updated your cart, but I could not finish calculating prices. Ask me to try again.',
    notPriced: 'I don’t have verified prices for the current cart yet.',
    unverified: 'I could not verify the basket against the catalog, so I am not showing a total. Please try again.',
    noBasket: missing => `No single store has confirmed products for every item${missing.length ? ` (missing: ${missing.join(', ')})` : ''}.`,
    overBudget: (total, budget) => `The cheapest complete basket costs ₪${total}, over your budget of ₪${budget}.`,
    partial: (store, total, has, count, missing) => `${store}: ₪${total} for ${has} of ${count} products (missing: ${missing.join(', ')}).`,
    all: (store, total, count) => `${store}: ₪${total} for all ${count} products.`,
    sameProducts: (count, totals) => `Only the products that all of these stores have (${count}): ${totals.join(', ')}.`,
    notIdentified: (product, closest) => `I couldn’t identify “${product}” in the stores’ price lists.${closest.length ? ` Did you mean one of these: ${closest.join(', ')}?` : ''}`,
    substitutions: 'You can pick substitutes for the missing items.',
    splitOffer: (count, total) => `You can pick substitutes or buy the list in ${count} stores for ₪${total}.`,
    split: (count, total) => `Split between ${count} stores: ₪${total} in total.`,
    basket: (store, total, items, met, possible) => `${store}: ₪${total} for ${items} item(s), ${met}/${possible} preferences met.`,
    prices: 'Sales are included. The store sets the final price at checkout.'
  },
  he: {
    empty: 'העגלה שלך ריקה. ספרו לי מה תרצו לקנות.',
    notDone: 'לא הצלחתי להוסיף את המוצרים שביקשת לעגלה.',
    replacementFailed: 'לא הצלחתי להכין את הרשימה החדשה. הרשימה הקודמת עדיין בעגלה.',
    quantityQuestion: 'מה הכמות ואיזו יחידת מידה רצית?',
    requirementQuestion: 'אילו דרישות חייבות להתקיים במוצרים שביקשת?',
    planQuestion: 'אילו מוצרים חשוב לך לכלול ברשימה?',
    resizeNotDone: 'לא הצלחתי להתאים את תוכנית הקניות למספר האנשים. הכמויות בעגלה נשארו כמו שהיו.',
    notUnderstood: 'מצטער, לא הבנתי. מה תרצו לקנות?',
    failed: (_message, code) => code === 'RATE_LIMITED' ? 'אני עדיין מטפל בבקשה הקודמת שלכם. נסו שוב בעוד רגע.' : 'מצטער, לא הצלחתי להשלים את הבקשה. נסו שוב בעוד רגע.',
    cancelled: 'הבקשה בוטלה.',
    stale: 'עדכנתי את העגלה, אבל לא הצלחתי לסיים לחשב את המחירים. בקשו ממני לנסות שוב.',
    notPriced: 'עדיין אין לי מחירים מאומתים לעגלה הנוכחית.',
    unverified: 'לא הצלחתי לאמת את הסל מול הקטלוג, ולכן לא מוצג סכום כולל. נסו שוב בבקשה.',
    noBasket: missing => `אין חנות אחת עם מוצרים מאושרים לכל הפריטים${missing.length ? ` (חסרים: ${missing.join(', ')})` : ''}.`,
    overBudget: (total, budget) => `הסל המלא הזול ביותר עולה ₪${total}, יותר מהתקציב של ₪${budget}.`,
    partial: (store, total, has, count, missing) => `${store}: ₪${total} עבור ${has} מתוך ${count} מוצרים (חסרים: ${missing.join(', ')}).`,
    all: (store, total, count) => `${store}: ₪${total} עבור כל ${count} המוצרים.`,
    sameProducts: (count, totals) => `רק המוצרים שיש בכל החנויות האלה (${count}): ${totals.join(', ')}.`,
    notIdentified: (product, closest) => `לא הצלחתי לזהות את "${product}" ברשימות המוצרים של החנויות.${closest.length ? ` אולי התכוונתם לאחד מאלה: ${closest.join(', ')}?` : ''}`,
    substitutions: 'אפשר לבחור תחליפים לפריטים החסרים.',
    splitOffer: (count, total) => `אפשר לבחור תחליפים או לקנות את הרשימה ב־${count} חנויות בסכום כולל של ₪${total}.`,
    split: (count, total) => `פיצול בין ${count} חנויות, בסכום כולל של ₪${total}.`,
    basket: (store, total, items, met, possible) => `${store}: ₪${total} עבור ${items === 1 ? 'פריט אחד' : `${items} פריטים`}, עמידה בהעדפות: ${met}/${possible}.`,
    prices: 'המחירים כוללים מבצעים. המחיר הסופי נקבע בקופה של החנות.'
  },
  ar: {
    replacementFailed: 'لم أتمكن من إعداد القائمة الجديدة. ما زالت القائمة السابقة في السلة.',
    quantityQuestion: 'ما الكمية ووحدة القياس المطلوبة؟',
    requirementQuestion: 'ما الشروط الضرورية في المنتجات المطلوبة؟',
    planQuestion: 'ما المنتجات التي تريد إدراجها في القائمة؟',
    empty: 'سلة المشتريات فارغة. أخبرني ماذا تريد أن تشتري.',
    notDone: 'لم أتمكن من إضافة المنتجات المطلوبة إلى السلة.',
    resizeNotDone: 'لم أتمكن من تعديل خطة التسوق حسب عدد الأشخاص. بقيت الكميات في السلة كما كانت.',
    notUnderstood: 'عذراً، لم أفهم. ماذا تريد أن تشتري؟',
    failed: (_message, code) => code === 'RATE_LIMITED' ? 'ما زلت أعمل على طلبك السابق. حاول مرة أخرى بعد قليل.' : 'عذراً، لم أتمكن من إكمال الطلب. حاول مرة أخرى بعد قليل.',
    cancelled: 'تم إلغاء الطلب.',
    stale: 'حدّثت سلتك، لكن لم أتمكن من إكمال حساب الأسعار. اطلب مني المحاولة مرة أخرى.',
    notPriced: 'ليست لدي أسعار مؤكدة للسلة الحالية بعد.',
    unverified: 'لم أتمكن من التحقق من السلة مقابل الكتالوج، لذلك لا أعرض المجموع. يرجى المحاولة مرة أخرى.',
    noBasket: missing => `لا يوجد متجر واحد فيه منتجات مؤكدة لكل الأصناف${missing.length ? ` (الأصناف الناقصة: ${missing.join('، ')})` : ''}.`,
    overBudget: (total, budget) => `أرخص سلة كاملة تكلّف ₪${total}، أكثر من ميزانيتك (₪${budget}).`,
    partial: (store, total, has, count, missing) => `${store}: ₪${total} مقابل ${has} من أصل ${count} من الأصناف (الناقص: ${missing.join('، ')}).`,
    all: (store, total, count) => `${store}: ₪${total} مقابل كل الأصناف (${count}).`,
    sameProducts: (count, totals) => `فقط الأصناف الموجودة في كل هذه المتاجر (${count}): ${totals.join('، ')}.`,
    notIdentified: (product, closest) => `لم أتمكن من التعرف على "${product}" في قوائم منتجات المتاجر.${closest.length ? ` هل تقصد أحد هذه المنتجات: ${closest.join('، ')}؟` : ''}`,
    substitutions: 'يمكنك اختيار بدائل للأصناف الناقصة.',
    splitOffer: (count, total) => `يمكنك اختيار بدائل أو شراء القائمة من ${count} متاجر مقابل ₪${total}.`,
    split: (count, total) => `القائمة مقسّمة على ${count} متاجر بإجمالي ₪${total}.`,
    basket: (store, total, items, met, possible) => `${store}: ₪${total} — عدد الأصناف: ${items}، التفضيلات المحققة: ${met}/${possible}.`,
    prices: 'الأسعار تشمل العروض. يُحدَّد السعر النهائي عند الدفع في المتجر.'
  },
  ru: {
    replacementFailed: 'Не удалось составить новый список. В корзине остался прежний список.',
    quantityQuestion: 'Какое количество и единицу измерения использовать?',
    requirementQuestion: 'Какие требования к товарам обязательны?',
    planQuestion: 'Какие продукты включить в список?',
    empty: 'Ваша корзина пуста. Что вы хотите купить?',
    notDone: 'Не удалось добавить запрошенные продукты в корзину.',
    resizeNotDone: 'Не удалось пересчитать план. Количество продуктов в корзине осталось прежним.',
    notUnderstood: 'Не удалось понять запрос. Что вы хотите купить?',
    failed: (_message, code) => code === 'RATE_LIMITED' ? 'Предыдущий запрос ещё выполняется. Попробуйте чуть позже.' : 'Не удалось завершить запрос. Попробуйте ещё раз.',
    cancelled: 'Запрос отменён.',
    stale: 'Корзина обновлена. Чтобы получить цены, попросите пересчитать её.',
    notPriced: 'Проверенных цен для этой корзины пока нет.',
    unverified: 'Не удалось проверить корзину по каталогу. Попробуйте ещё раз.',
    noBasket: missing => `В одном магазине нет всех нужных продуктов${missing.length ? ` (не найдены: ${missing.join(', ')})` : ''}.`,
    overBudget: (total, budget) => `Самая дешёвая полная корзина стоит ₪${total}, это больше бюджета ₪${budget}.`,
    partial: (store, total, has, count, missing) => `${store}: ₪${total} за ${has} из ${count} продуктов (нет: ${missing.join(', ')}).`,
    all: (store, total, count) => `${store}: ₪${total} за все продукты (${count}).`,
    sameProducts: (count, totals) => `Только продукты, которые есть во всех этих магазинах (${count}): ${totals.join(', ')}.`,
    notIdentified: (product, closest) => `Не удалось найти «${product}» в списках товаров магазинов.${closest.length ? ` Возможно, вы имели в виду: ${closest.join(', ')}?` : ''}`,
    substitutions: 'Можно выбрать замену для отсутствующих продуктов.',
    splitOffer: (count, total) => `Можно выбрать замену или разделить покупки между магазинами (${count}). Итого ₪${total}.`,
    split: (count, total) => `Корзина разделена между магазинами (${count}). Итого ₪${total}.`,
    basket: (store, total, items, met, possible) => `${store}: ₪${total}, позиции: ${items}, пожелания учтены: ${met}/${possible}.`,
    prices: 'Цены указаны с учётом акций. Окончательную цену магазин покажет при оформлении.'
  }
};

/** Deterministic answer, in the customer's language, used when the model cannot produce one. */
export function fallbackSummary(cart: Cart, language: Language = 'en', cartChanged = true): string {
  const text = SUMMARY_TEXT[language];
  if (!cart.items.length) return text.empty;
  if (!isCalculationFresh(cart) || !cart.calculation) return cartChanged ? text.stale : text.notPriced;
  if (cart.calculation.status === 'VERIFICATION_FAILED') return text.unverified;
  const { parts, split } = shownBaskets(cart);
  const localName = (storeKey: string) => localizedStore(messages[language], storeName(storeKey));
  if (!parts.length) {
    const { result } = cart.calculation;
    const missing = result.excludedStores.flatMap(store => store.missingItems.map(item => item.product));
    const unidentified = cart.calculation.itemDiagnostics.filter(entry => entry.matched === 0 && (!missing.length || missing.includes(entry.product)));
    const offer = availableSplit(cart);
    const coverage = listCoverage(result, cart.mode);
    const lacks = new Map(result.excludedStores.map(store => [store.storeKey, store.missingItems.map(item => item.product)]));
    const perStore = coverage.stores.flatMap(({ storeKey, basket }) => !basket ? [] : lacks.get(storeKey)?.length
      ? [text.partial(localName(storeKey), basket.totalPriceIls, basket.items.length, coverage.lines.length, lacks.get(storeKey)!)]
      : [text.all(localName(storeKey), basket.totalPriceIls, coverage.lines.length)]);
    const shared = coverage.stores.flatMap(store => store.sharedTotalIls === null ? [] : [`${localName(store.storeKey)} ₪${store.sharedTotalIls}`]);
    const next = [
      ...unidentified.map(entry => text.notIdentified(entry.product, entry.closestProducts ?? [])),
      ...(offer ? [text.splitOffer(offer.storeCount, offer.totalPriceIls)] : missing.length || unidentified.length ? [text.substitutions] : [])
    ].join(' ');
    return [
      cart.budget && result.cheapestOverBudgetIls ? text.overBudget(result.cheapestOverBudgetIls, cart.budget.amountIls)
        : result.storeComparisons.length ? '' : text.noBasket(perStore.length ? [] : [...new Set(missing)]),
      ...perStore,
      ...(shared.length ? [text.sameProducts(coverage.sharedCount, shared)] : []),
      next
    ].filter(Boolean).join('\n');
  }
  const describe = (basket: (typeof parts)[number]) => [
    text.basket(localName(basket.storeKey), basket.totalPriceIls, basket.items.length, basket.preferencesSatisfied, basket.preferencesPossible),
    ...basket.items.map(line => `• ${line.item}: ${line.products.map(product => product.package.isWeighted
      ? `≈${product.package.quantity} ${product.package.unit} ${product.productName}`
      : `${product.packageCount} × ${product.productName}`).join(' + ')} — ₪${line.totalPriceIls}`)
  ];
  return [
    ...(split ? [text.split(split.storeCount, split.totalPriceIls)] : []),
    ...parts.flatMap(describe),
    text.prices
  ].join('\n');
}

/**
 * Where one run's time went: the agent's own Gemini turns (including the final answer), each
 * tool (Gemini product checks are part of the tool that ran them), and the rest (database, setup).
 */
export function timingSummary(totalMs: number, geminiMs: number, geminiTurns: number, tools: AgentToolSummary[]) {
  const byTool = new Map<string, { ms: number; calls: number }>();
  for (const tool of tools) {
    const entry = byTool.get(tool.name) ?? { ms: 0, calls: 0 };
    byTool.set(tool.name, { ms: entry.ms + tool.durationMs, calls: entry.calls + 1 });
  }
  const toolsMs = [...byTool.values()].reduce((sum, entry) => sum + entry.ms, 0);
  const breakdown = [...byTool].map(([name, entry]) => `${name}${entry.calls > 1 ? ` ×${entry.calls}` : ''} ${formatDuration(entry.ms)}`);
  return {
    totalMs,
    geminiMs,
    geminiTurns,
    toolsMs,
    ...(breakdown.length ? { tools: breakdown.join(', ') } : {}),
    otherMs: Math.max(0, totalMs - geminiMs - toolsMs)
  };
}

function historyContents(messages: ChatMessage[]): Content[] {
  return messages.slice(-HISTORY_MESSAGES)
    .filter(message => message.kind !== 'error')
    .map(message => ({ role: message.role === 'user' ? 'user' : 'model', parts: [{ text: message.content }] }));
}

const normalizeReply = (reply: string) => reply.normalize('NFKC').trim().toLowerCase()
  .replace(/[.!?؟]+$/u, '').replace(/\s+/gu, ' ').trim();
const AFFIRMATION = /^(?:yes(?:,? please)?|sure|okay|ok|go ahead|do it|you choose|כן(?:,? בבקשה)?|בסדר|אוקיי|תבחר(?:י)?|נعم|أجل|ايوه|أيوه|آه|تمام|اختار أنت|да(?:,? пожалуйста)?|хорошо|выбирай)$/u;
const REFUSAL = /^(?:no(?:,? thanks)?|לא(?:,? תודה)?|لا(?:،? شكرا)?|нет(?:,? спасибо)?)$/u;

/** At most four words: an answer to the open question, not a new request. */
const isShortAnswer = (answer: string) => answer.length > 0 && answer.split(' ').length <= 4;

/** Use the customer message that led to this question as evidence for an approval or option. */
function clarifiedRequest(session: ShoppingSession, reply: string, choice: ShoppingChoiceReply | null, flow?: ShoppingContinuation): ShoppingToolContext['clarifiedRequest'] {
  const pending = session.pendingClarification;
  if (pending?.quantityPromotion) return;
  const answer = normalizeReply(reply);
  const confirmed = AFFIRMATION.test(answer);
  if (pending?.shopping || pending?.confirmation) {
    const sourceId = flow?.sourceMessageId ?? choice?.menu.sourceMessageId;
    if (!sourceId) {
      // Answers in free words to several questions are read by the agent (see openDetails).
      if (pending.form) return;
      // A short typed answer to the menu ("fingers" to "which chocolate?") completes the original request.
      const menuSource = pending.shopping && !REFUSAL.test(answer) && isShortAnswer(answer)
        ? session.messages.find(message => message.role === 'user' && message.id === pending.shopping?.sourceMessageId) : undefined;
      return menuSource && { id: menuSource.id, text: `${menuSource.content.trim()} ${reply.trim()}`, createdAt: menuSource.createdAt, confirmed: false };
    }
    const source = session.messages.find(message => message.role === 'user' && message.id === sourceId);
    if (source) return { id: source.id, text: source.content, createdAt: source.createdAt, confirmed: true };
    return;
  }
  if (!pending || REFUSAL.test(answer)) return;
  const chosen = confirmed || pending.options.some(option => normalizeReply(option) === answer);
  // A short free answer ("fingers" to "which Kinder?") completes the question; a longer message is a new request.
  if (!chosen && !isShortAnswer(answer)) return;
  const question = session.messages.findLast(message => message.role === 'assistant' && message.kind === 'clarification' && message.content === pending.question);
  if (!question?.runId) return;
  const source = session.messages.findLast(message => message.role === 'user' && message.runId === question.runId);
  if (!source) return;
  if (chosen) return { id: source.id, text: source.content, createdAt: source.createdAt, confirmed };
  return { id: source.id, text: `${source.content.trim()} ${reply.trim()}`, createdAt: source.createdAt, confirmed: false };
}

/** The text of the customer message that opened the pending shopping menu, if any. */
function menuRequest(session: ShoppingSession): string | undefined {
  const sourceId = session.pendingClarification?.shopping?.sourceMessageId;
  return sourceId ? session.messages.find(message => message.role === 'user' && message.id === sourceId)?.content : undefined;
}

/** Run independent database steps at the same time. All of them have ended before a failure is reported, so none still writes after it. */
async function together<T extends readonly unknown[]>(steps: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const results = await Promise.allSettled(steps);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return Promise.all(steps) as unknown as Promise<T>;
}

/**
 * One customer message -> one bounded agent run. The cart in MongoDB stays the source
 * of truth; the run ends with a verified, persisted cart or a clear error.
 */
export async function runShoppingAgent(options: RunAgentOptions): Promise<RunAgentResult> {
  const { db, sessionId, emit, signal, trace } = options;
  const now = options.now ?? (() => new Date());
  // Keep sentence and list boundaries while making copied quotes stable across extra spaces.
  const text = options.message.trim().replace(/[^\S\r\n]+/gu, ' ');
  if (!text) throw new ValidationError('Type a message first.');
  if (text.length > MAX_MESSAGE_CHARS) throw new ValidationError(`Messages can be at most ${MAX_MESSAGE_CHARS} characters.`);

  const [knownSession, recentRuns] = await Promise.all([getSession(db, sessionId), countRecentRuns(db, sessionId, RATE_WINDOW_MS)]);
  if (!knownSession) throw new UnauthorizedError();
  // Answer in the customer's language: as the voice model heard it, else by the message's
  // words, else as in their earlier messages (for "2" or "👍"). Never left to the model.
  const fromWords = detectLanguage(text);
  const fromEarlier = conversationLanguage(knownSession.messages);
  const language = options.language ?? fromWords ?? fromEarlier ?? 'en';
  const languageSource = options.language ? (options.via === 'voice' ? 'as Gemini Live heard it' : 'sent by the page with a suggestion button')
    : fromWords ? 'from the words of this message' : fromEarlier ? 'from earlier messages' : 'the default';
  trace?.detail('customer message', {
    text,
    ...(options.via ? { via: options.via } : {}),
    replyLanguage: `${LANGUAGE_NAMES[language]} (${languageSource})`,
    ...(knownSession.pendingClarification ? { answersQuestion: knownSession.pendingClarification.question } : {})
  });
  trace?.('agent.checkingRateLimit');
  if (recentRuns >= RATE_MAX_RUNS) {
    throw new RateLimitError('Too many requests in a short time. Wait a few minutes and try again.');
  }
  const runId = newId('run');
  // From here on use the session as it was locked: another tab could have sent a reply since it was read above.
  const session = await acquireRunLock(db, sessionId, runId, RUN_LOCK_MS);
  trace?.('agent.lock.acquired', { runId });
  const startedAt = now();
  const toolSummaries: AgentToolSummary[] = [];
  let usage: TokenUsage = { promptTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0 };
  let modelTurns = 0;
  let geminiMs = 0;
  let pipeline: CartPipeline | null = null;

  try {
    const userMessage: ChatMessage = {
      id: newId('msg'), role: 'user', content: text, kind: 'text', runId, createdAt: startedAt,
      ...(options.via ? { via: options.via } : {}),
      ...(options.photo ? { hasPhoto: true } : {})
    };
    const ownerId = session.checkoutOwnerId ?? session._id;
    const [initialCart, memory, stores] = await together([
      getOrCreateCart(db, sessionId),
      listShoppingMemory(db, ownerId),
      findStores(db),
      appendMessages(db, sessionId, [userMessage]),
      createAgentRun(db, {
        _id: runId, sessionId, status: 'running', model: options.model.name, startedAt, finishedAt: null, durationMs: null,
        modelTurns: 0, toolCalls: [], matcherModelCalls: 0, tokenUsage: usage, error: null
      })
    ]);
    trace?.('agent.message.saved', { role: 'user' });
    emit({ type: 'agent.started', runId, userText: text });
    trace?.('cart.loaded', { items: initialCart.items.length, revision: initialCart.revision });

    let progressTarget: ((progress: PipelineProgress) => void) | null = null;
    pipeline = new CartPipeline({
      db,
      matcher: options.matcher,
      signal,
      trace,
      onProgress: progress => progressTarget?.(progress)
    });
    const receiptPhoto = Boolean(options.photo && (RECEIPT_REQUEST.test(text) || session.pendingClarification?.receiptReview));
    const savedQuestion = options.photo && !receiptPhoto ? null : session.pendingClarification;
    const pendingClarification = savedQuestion?.confirmation === 'pantry' && savedQuestion.pantryTopic && !savedQuestion.pantryItems
      ? { ...savedQuestion, pantryItems: [{ topic: savedQuestion.pantryTopic, product: savedQuestion.pantryTopic }] }
      : savedQuestion;
    const answer = normalizeReply(text);
    const yes = AFFIRMATION.test(answer);
    const no = REFUSAL.test(answer);
    const promotion = pendingClarification?.quantityPromotion;
    const promotionAnswer = promotion ? readPromotionAnswer(text, promotion.offerKeys.length, no) : null;
    const stalePromotionButton = promotion
      ? Boolean(options.replyTo && promotionAnswer !== null && promotion.messageId !== options.replyTo)
      : isPromotionButton(text);
    const savingsAnswer = pendingClarification?.savings ? readSavingsAnswer(answer, language, yes, no) : null;
    const asksDetails = !promotion && Boolean(pendingClarification?.form || pendingClarification?.pantryItems);
    const answers = pendingClarification && asksDetails ? readDetails(pendingClarification, text, answer, yes, no) : undefined;
    const details = pendingClarification && answers ? applyDetails(pendingClarification, answers) : undefined;
    const confirmation = typeof details === 'object' ? details.flow : details ?? readConfirmation(pendingClarification, answer, no);
    const shoppingChoice = typeof details === 'object' ? details.shoppingChoice ?? null
      : typeof confirmation === 'object' && confirmation.selected ? confirmation.selected
        : pendingClarification?.shopping && !asksDetails ? readShoppingChoice(pendingClarification.shopping, answer, yes, no) : null;
    const flow = typeof confirmation === 'object' ? confirmation : shoppingChoice ? pendingClarification?.continuation : undefined;
    const previousRequest = clarifiedRequest(session, text, shoppingChoice, flow);
    const detailsSource = asksDetails && !answers
      ? session.messages.find(message => message.role === 'user' && message.id === pendingClarification?.continuation?.sourceMessageId) : undefined;
    if (typeof details === 'object') await savePantryAnswers(db, ownerId, memory, details.flow.pantryAnswers);
    const toolContext: ShoppingToolContext = {
      db,
      sessionId,
      ownerId,
      language,
      memory,
      hasPhoto: Boolean(options.photo),
      receiptReview: pendingClarification?.receiptReview,
      promotionLookup: options.promotionLookup,
      productIdentification: pendingClarification?.productIdentification,
      shoppingChoice: previousRequest ? shoppingChoice ?? undefined : undefined,
      continuation: previousRequest ? flow : undefined,
      savingsApproval: savingsAnswer === 'apply' ? pendingClarification?.savings : undefined,
      userMessage: { id: userMessage.id, text },
      hasPendingClarification: Boolean(pendingClarification),
      clarifiedRequest: previousRequest,
      openDetails: pendingClarification && detailsSource
        ? { pending: pendingClarification, request: { id: detailsSource.id, text: detailsSource.content, createdAt: detailsSource.createdAt } } : undefined,
      menuRequest: menuRequest(session),
      pipeline,
      trace,
      setProgressTarget: target => { progressTarget = target; },
      onCartSaved: cart => emit({ type: 'cart.updated', runId, cart: toCartView(cart) }),
      coveredQuotes: []
    };
    const allTools = createShoppingTools(toolContext);
    if (flow?.destination === 'replace') {
      // Keep the handler for a stale call so it can explain how to resume without clearing.
      const clear = allTools.find(tool => tool.name === 'clearCart');
      if (clear) clear.hidden = true;
    }
    const tools = options.photo ? allTools.filter(tool => tool.name === (receiptPhoto ? 'reviewReceipt' : 'offerPhotoMeal')) : allTools;
    const today = startedAt.toISOString().slice(0, 10);
    trace?.('agent.context.ready', { stores: stores.length, messages: session.messages.length, pendingClarification: Boolean(pendingClarification), language });

    const loopStarted = Date.now();
    // The first turn starts from the cart loaded above; tools can change it before every later turn.
    let loadedCart: Cart | null = initialCart;
    const cartForTurn = async () => {
      const cart = loadedCart ?? await getOrCreateCart(db, sessionId);
      loadedCart = null;
      // Check changed products while Gemini plans its next step, so pricing joins work already under way.
      if (cart.items.length && cart.revision !== initialCart.revision && !isCalculationFresh(cart)) {
        const checks = toolContext.pipeline.prepare(cart);
        options.defer?.(checks);
      }
      return cart;
    };
    let promotionReply: LoopOutcome | null = null;
    if (stalePromotionButton || (promotion && promotionAnswer !== null)) {
      const t = promotionCopy[language];
      let reply = t.changed;
      let clarification = null;
      const calls: AgentToolSummary[] = [];
      if (stalePromotionButton || promotionAnswer === 'choose') {
        if (promotion?.revision === initialCart.revision && pendingClarification) {
          clarification = pendingClarification;
          reply = clarification.question;
        }
      } else if (Array.isArray(promotionAnswer) && promotion && !promotionAnswer.length) {
        reply = t.kept;
      } else if (Array.isArray(promotionAnswer) && promotion && options.promotionLookup) {
        const callId = newId('promo');
        const tool = 'applyQuantityPromotions';
        const started = Date.now();
        emit({ type: 'tool.started', runId, callId, tool, label: 'Applying approved quantity offers' });
        progressTarget = progress => emit({ type: 'tool.progress', runId, callId, tool, message: progress.message, processed: progress.processed, total: progress.total });
        try {
          const applied = await applyQuantityPromotions({
            db, cart: initialCart, pending: promotion, selection: promotionAnswer,
            lookup: options.promotionLookup, pipeline, group: userMessage.id, signal
          });
          if (applied.status === 'applied') {
            emit({ type: 'cart.updated', runId, cart: toCartView(applied.cart) });
            reply = promotionAppliedMessage(applied.offers, language);
          } else {
            reply = t[applied.status];
            if (applied.status === 'changed' && applied.report) {
              clarification = promotionQuestion(applied.report, initialCart.revision, language,
                `${reply}\n\n${basketPromotionsMessage(applied.report, language)}`);
              if (clarification) reply = clarification.question;
            }
          }
          const status = applied.status === 'applied' ? 'ok' : 'error';
          const durationMs = Date.now() - started;
          const summary = applied.status === 'applied' ? t.applied : t[applied.status];
          calls.push({ name: tool, status, durationMs, summary });
          emit({ type: 'tool.completed', runId, callId, tool, status, summary, durationMs });
        } catch (error) {
          signal.throwIfAborted();
          trace?.detail('Quantity offer approval could not be saved', error, 'warn');
          reply = error instanceof ConflictError ? t.changed : t.cannotApply;
          const durationMs = Date.now() - started;
          calls.push({ name: tool, status: 'error', durationMs, summary: reply });
          emit({ type: 'tool.completed', runId, callId, tool, status: 'error', summary: reply, durationMs });
        } finally {
          progressTarget = null;
        }
      }
      promotionReply = { status: clarification ? 'clarification' : 'completed', text: reply, clarification, verifiedAnswer: true,
        modelTurns: 0, modelMs: 0, toolCalls: calls, usage, error: null, contents: [], malformedReplies: 0 };
    }
    const repeatQuestion = pendingClarification?.confirmation && !pendingClarification.form && !confirmation && (yes || /^[1-9]$/u.test(answer)) ? pendingClarification : null;
    const simpleReply: LoopOutcome | null = confirmation === 'keep' || savingsAnswer === 'keep' || repeatQuestion ? {
      status: repeatQuestion ? 'clarification' : 'completed', text: repeatQuestion?.question ?? (savingsAnswer === 'keep' ? savingsCopy[language].kept : keptCartMessage(language)),
      clarification: repeatQuestion, modelTurns: 0, modelMs: 0, toolCalls: [], usage, error: null, contents: [], malformedReplies: 0
    } : null;
    const outcome = promotionReply ?? simpleReply ?? await runAgentLoop({
      model: options.model,
      tools,
      signal,
      limits: options.limits,
      trace,
      contents: [...historyContents(session.messages), { role: 'user', parts: [{ text }, ...(options.photo ? [{ inlineData: options.photo }] : [])] }],
      systemInstruction: async () => buildSystemInstruction({
        cart: await cartForTurn(), stores, today, pendingClarification, clarifiedRequest: toolContext.clarifiedRequest?.text, language,
        memory, shoppingChoice: toolContext.shoppingChoice, choiceApplied: toolContext.choiceApplied,
        continuation: toolContext.clarifiedRequest ? toolContext.continuation : undefined, openDetails: toolContext.openDetails?.pending, savingsApproved: savingsAnswer === 'apply', hasPhoto: Boolean(options.photo),
        receiptPhoto, receiptReview: pendingClarification?.receiptReview,
        productIdentification: pendingClarification?.productIdentification
      }),
      hooks: {
        toolStarted: (callId, tool) => emit({ type: 'tool.started', runId, callId, tool: tool.name, label: tool.label }),
        toolProgress: (callId, tool, message, processed, total) => emit({ type: 'tool.progress', runId, callId, tool: tool.name, message, processed, total }),
        toolCompleted: (callId, tool, status, summary, durationMs) => emit({ type: 'tool.completed', runId, callId, tool, status, summary, durationMs })
      }
    });
    usage = outcome.usage;
    modelTurns = outcome.modelTurns;
    geminiMs = outcome.modelMs;
    toolSummaries.push(...outcome.toolCalls);
    trace?.('agent.loop.finished', { status: outcome.status, modelTurns, toolCalls: toolSummaries.length, durationMs: Date.now() - loopStarted });

    if (outcome.status === 'cancelled') {
      throw new AppError('The request was cancelled.', { status: 499, code: 'CANCELLED' });
    }
    if (outcome.status === 'failed') throw outcome.error ?? new AppError('The agent could not finish.');

    let content = outcome.text;
    let kind: ChatMessage['kind'] = 'text';
    let messageOptions: string[] | undefined;
    let cart = await getOrCreateCart(db, sessionId);
    const cartChanged = cart.revision !== initialCart.revision &&
      toolSummaries.some(summary => summary.status === 'ok' && CART_TOOL_NAMES.has(summary.name));
    const additions = toolSummaries.filter(summary => summary.name === 'addItems' || summary.name === 'addRecipe' ||
      summary.name === 'addMealMenu' || summary.name === 'addTravelBreakfast' || summary.name === 'setMoveInBasket');
    const resize = toolSummaries.findLast(summary => summary.name === 'resizeShoppingPlan');
    const additionSucceeded = additions.some(entry => entry.status === 'ok');
    const additionsFailed = additions.length > 0 && !additionSucceeded && resize?.status !== 'ok';
    const resizeFailed = resize?.status === 'error' && !additionSucceeded;
    const replacement = toolContext.continuation?.destination === 'replace' ? toolContext.continuation : null;
    const copy = SUMMARY_TEXT[language];
    let clarification = outcome.clarification;
    // A successful budget change or calculation cannot stand in for the requested groceries.
    if (!clarification && replacement && !additionSucceeded) {
      clarification = cartQuestion(language, replacement, cart.itemsVersion);
      clarification.question = `${copy.replacementFailed} ${clarification.question}`;
    } else if (!clarification && additionsFailed && !toolContext.clarifiedRequest && !resizeFailed) {
      const failure = additions.at(-1)!.summary;
      const question = /quantity|unit|amount/i.test(failure) ? copy.quantityQuestion
        : /requirement|qualifier|constraint/i.test(failure) ? copy.requirementQuestion : copy.planQuestion;
      clarification = { question: `${copy.notDone} ${question}`, options: [] };
    }
    if (clarification) {
      kind = 'clarification';
      content = clarification.question;
      messageOptions = clarification.options;
      emit({ type: 'clarification.required', runId, question: content, options: messageOptions });
    } else if (resizeFailed || additionsFailed) {
      trace?.(resizeFailed ? 'agent.finalAnswer.planResizeFailed' : 'agent.finalAnswer.cartAddFailed');
      content = resizeFailed ? copy.resizeNotDone : copy.notDone;
    } else if (!outcome.verifiedAnswer) {
      // Automatically verify prices after a cart edit. Read-only turns can use saved prices.
      const needsCalculation = cartChanged && cart.items.length > 0 && !isCalculationFresh(cart);
      trace?.('cart.finalization.checked', { items: cart.items.length, needsCalculation });
      if (needsCalculation) {
        const callId = newId('final');
        const started = Date.now();
        emit({ type: 'tool.started', runId, callId, tool: 'optimizeBasket', label: 'Verifying your final cart' });
        toolContext.setProgressTarget(progress => emit({ type: 'tool.progress', runId, callId, tool: 'optimizeBasket', message: progress.message, processed: progress.processed, total: progress.total }));
        try {
          cart = await calculateAndSave(toolContext);
          const summary = cart.calculation?.status ?? 'calculated';
          toolSummaries.push({ name: 'optimizeBasket', status: 'ok', durationMs: Date.now() - started, summary: `finalization: ${summary}` });
          emit({ type: 'tool.completed', runId, callId, tool: 'optimizeBasket', status: 'ok', summary: summary === 'COMPLETE' ? 'Every price double-checked' : summary === 'NO_COMPLETE_BASKET' ? 'No single store has everything' : summary === 'VERIFICATION_FAILED' ? 'Could not double-check the basket' : 'Prices updated', durationMs: Date.now() - started });
          trace?.('agent.finalAnswer.started');
          const answerStarted = Date.now();
          const finalAnswer = await finalAnswerAfterRecalculation(options, outcome, cart, signal, language).catch(error => {
            trace?.('agent.finalAnswer.failed', { code: toPublicError(error).code }, 'warn');
            trace?.detail('Gemini could not write the final answer, so the cart summary is used', error, 'warn');
            return '';
          });
          const answerMs = Date.now() - answerStarted;
          geminiMs += answerMs;
          trace?.('agent.finalAnswer.completed', { source: finalAnswer ? 'model' : 'cartSummary', durationMs: answerMs });
          content = finalAnswer || fallbackSummary(cart, language);
          modelTurns++;
        } catch (error) {
          trace?.detail('the final cart check failed', error, 'warn');
          emit({ type: 'tool.completed', runId, callId, tool: 'optimizeBasket', status: 'error', summary: errorMessage(error).slice(0, 200), durationMs: Date.now() - started });
          toolSummaries.push({ name: 'optimizeBasket', status: 'error', durationMs: Date.now() - started, summary: errorMessage(error).slice(0, 200) });
          content = `${content ? `${content}\n\n` : ''}${SUMMARY_TEXT[language].unverified}`;
        } finally {
          toolContext.setProgressTarget(null);
        }
      }
      const struggled = outcome.status === 'limit_reached' || outcome.malformedReplies > 0 || toolSummaries.some(summary => summary.status === 'error');
      const unfinished = () => struggled ? SUMMARY_TEXT[language].notDone : SUMMARY_TEXT[language].notUnderstood;
      if (!content) {
        trace?.('agent.finalAnswer.usedCartSummary');
        content = !cart.items.length && !cartChanged ? unfinished() : fallbackSummary(cart, language, cartChanged);
      } else {
        // Check Gemini's answer against the verified cart before the customer sees it.
        const check = (answer: string) => answerProblems(answer, { cart, language, message: text, cartChanged, stores });
        let problems = check(content);
        if (problems.length === 1 && problems[0] === 'price') {
          const trimmed = withoutPriceExamples(content);
          if (trimmed && trimmed !== content && !check(trimmed).length) {
            content = trimmed;
            problems = [];
          }
        }
        if (problems.length && problems.every(problem => ['language', 'price', 'amount'].includes(problem))) {
          const started = Date.now();
          const rewritten = await repairAnswer(options, outcome, cart, content, signal, language, problems).catch(() => '');
          geminiMs += Date.now() - started;
          modelTurns++;
          // A rewrite that lost most of the answer ("Done.") says less than the verified summary.
          if (rewritten.length * 4 >= content.length && !check(rewritten).length) {
            content = rewritten;
            problems = [];
          }
        }
        if (problems.length) {
          trace?.('agent.answer.replaced', { problems: problems.join(',') }, 'warn');
          trace?.detail('Gemini\'s answer did not match the verified cart, so the verified summary is used', { problems, answer: content });
          content = cart.items.length ? fallbackSummary(cart, language, cartChanged) : unfinished();
        }
      }
    }

    content = withLocalizedStores(messages[language], content);
    if (kind === 'text' && !outcome.verifiedAnswer && cartChanged && options.promotionLookup &&
        isCalculationFresh(cart) && shownBaskets(cart).parts.length && !signal.aborted) {
      const callId = newId('promo');
      const started = Date.now();
      const tool = 'compareBasketPromotions';
      emit({ type: 'tool.started', runId, callId, tool, label: 'Checking quantity offers' });
      const seen = session.offeredPromotions ?? [];
      const report = await basketPromotionReport(db, cart, options.promotionLookup, signal)
        .then(found => newOffers(found, seen), () => null);
      const status = report?.reports.some(Boolean) ? 'ok' : 'error';
      const summary = status === 'ok' ? 'Checked quantity offers' : 'Published quantity offers were unavailable';
      const durationMs = Date.now() - started;
      toolSummaries.push({ name: tool, status, durationMs, summary });
      emit({ type: 'tool.completed', runId, callId, tool, status, durationMs, summary });
      const promotionText = report && basketPromotionsMessage(report, language, true);
      if (promotionText && report) {
        content = `${content}\n\n${promotionText}`;
        clarification = promotionQuestion(report, cart.revision, language, content);
        if (clarification) {
          kind = 'clarification';
          content = clarification.question;
          messageOptions = clarification.options;
          emit({ type: 'clarification.required', runId, question: content, options: messageOptions });
        }
      }
    }

    const candidates = outcome.clarification?.productIdentification?.candidates;
    const attachment: ChatAttachment | undefined = candidates?.length
      ? { type: 'productPhotos', candidates } : outcome.attachment;
    const assistant: ChatMessage = {
      id: newId('msg'), role: 'assistant', content: content.slice(0, outcome.verifiedAnswer || clarification?.savings || clarification?.quantityPromotion ? 20_000 : 6000), kind, runId, createdAt: now(),
      ...(messageOptions?.length ? { options: messageOptions } : {}), ...(clarification?.form ? { form: clarification.form } : {}),
      ...(attachment ? { attachment } : {})
    };
    const offerKeys = clarification?.quantityPromotion?.offerKeys ?? [];
    const nextClarification = clarification ? { ...clarification, question: assistant.content, options: messageOptions ?? [],
      ...(clarification.quantityPromotion && { quantityPromotion: { ...clarification.quantityPromotion, messageId: assistant.id } }) }
      : (savingsAnswer === 'apply' && !cartChanged && !outcome.verifiedAnswer) ||
        (stalePromotionButton && !promotion) ||
        (toolContext.clarifiedRequest && (additionsFailed || (toolContext.shoppingChoice && !toolContext.choiceApplied))) ? pendingClarification : null;
    const finishedAt = now();
    await together([
      appendMessages(db, sessionId, [assistant]),
      updateSessionState(db, sessionId, {
        pendingClarification: nextClarification,
        ...(offerKeys.length ? { offeredPromotions: [...new Set([...session.offeredPromotions ?? [], ...offerKeys])].slice(-60) } : {}),
        intent: nextClarification ? 'CLARIFICATION' : 'SHOPPING'
      }),
      finishAgentRun(db, runId, {
        status: kind === 'clarification' ? 'clarification' : 'completed',
        finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(), modelTurns, toolCalls: toolSummaries,
        matcherModelCalls: pipeline.modelCalls, tokenUsage: usage, error: null
      })
    ]);
    trace?.('agent.message.saved', { role: 'assistant', kind });
    trace?.('agent.session.updated', { pendingClarification: Boolean(nextClarification) });
    trace?.('agent.run.saved', { modelTurns, toolCalls: toolSummaries.length, matcherModelCalls: pipeline.modelCalls });
    trace?.('agent.timing', timingSummary(finishedAt.getTime() - startedAt.getTime(), geminiMs, modelTurns, toolSummaries));
    emit({ type: 'agent.completed', runId, message: { id: assistant.id, content: assistant.content, kind,
      ...(assistant.options ? { options: assistant.options } : {}), ...(assistant.form ? { form: assistant.form } : {}), ...(attachment ? { attachment } : {}) } });
    return { runId, status: clarification && outcome.status === 'completed' ? 'clarification' : outcome.status, message: assistant };
  } catch (error) {
    const publicError = toPublicError(error);
    const cancelled = publicError.code === 'CANCELLED' || signal.aborted;
    trace?.detail(cancelled ? 'run cancelled' : 'run failed', error, cancelled ? 'info' : 'error');
    const failure: ChatMessage = {
      id: newId('msg'), role: 'assistant', kind: 'error', runId, createdAt: now(),
      content: cancelled ? SUMMARY_TEXT[language].cancelled : SUMMARY_TEXT[language].failed(publicError.message, publicError.code)
    };
    const finishedAt = now();
    const [messageWrite, runWrite] = await Promise.allSettled([
      appendMessages(db, sessionId, [failure]),
      finishAgentRun(db, runId, {
        status: cancelled ? 'cancelled' : 'failed', finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(),
        modelTurns, toolCalls: toolSummaries, matcherModelCalls: pipeline?.modelCalls ?? 0, tokenUsage: usage,
        error: errorMessage(error).slice(0, 500)
      })
    ]);
    trace?.('agent.failure.recorded', {
      cancelled, messageSaved: messageWrite.status === 'fulfilled', runSaved: runWrite.status === 'fulfilled'
    }, messageWrite.status === 'rejected' || runWrite.status === 'rejected' ? 'warn' : 'info');
    trace?.('agent.timing', timingSummary(finishedAt.getTime() - startedAt.getTime(), geminiMs, modelTurns, toolSummaries));
    emit({ type: 'agent.failed', runId, error: { code: publicError.code, message: publicError.message } });
    return { runId, status: cancelled ? 'cancelled' : 'failed', message: failure };
  } finally {
    try {
      await releaseRunLock(db, sessionId, runId);
      trace?.('agent.lock.released');
    } catch (error) {
      trace?.('agent.lock.releaseFailed', { code: toPublicError(error).code }, 'warn');
    }
  }
}

/** Allow one text-only correction. The caller verifies the entire revision again. */
async function repairAnswer(options: RunAgentOptions, outcome: LoopOutcome, cart: Cart, answer: string, signal: AbortSignal,
  language: Language, problems: AnswerProblem[]): Promise<string> {
  const stores = await findStores(options.db);
  const response = await withDeadline(30_000, signal, limited => options.model.generate({
    systemInstruction: buildSystemInstruction({ cart, stores, today: new Date().toISOString().slice(0, 10), pendingClarification: null, language }),
    contents: [...outcome.contents, { role: 'model', parts: [{ text: answer }] }, { role: 'user', parts: [{
      text: `SYSTEM NOTE: Rewrite your last answer in ${LANGUAGE_NAMES[language]}. Correct these issues: ${problems.join(', ')}. ` +
        'Keep the answer focused on the latest request. Preserve the verified details and any relevant question. Remove unsupported numbers, even suggested prices. Do not invent amounts or claim a new action.'
    }] }],
    tools: [],
    toolMode: 'NONE',
    signal: limited
  }));
  return response.text;
}

/** One extra text-only turn so the final answer describes the verified, saved cart. */
async function finalAnswerAfterRecalculation(options: RunAgentOptions, outcome: LoopOutcome, cart: Cart, signal: AbortSignal, language: Language): Promise<string> {
  // This note is the last "user" turn the model sees, so it repeats the reply language:
  // without it the model tends to answer the English note in English.
  const note = `SYSTEM NOTE: The cart changed after your last calculation, so the backend recalculated and verified it. Verified result: ${JSON.stringify(summarizeCalculationForAgent(cart))}. ` +
    `Requested items: ${cart.items.map(item => `${item.product} (${formatQuantity(item.quantity)})`).join(', ')}. Give the customer your final answer based only on this result, written in ${LANGUAGE_NAMES[language]}.`;
  const stores = await findStores(options.db);
  const response = await withDeadline(45_000, signal, limited => options.model.generate({
    systemInstruction: buildSystemInstruction({ cart, stores, today: new Date().toISOString().slice(0, 10), pendingClarification: null, language }),
    contents: [...outcome.contents, ...(outcome.text ? [{ role: 'model', parts: [{ text: outcome.text }] }] : []), { role: 'user', parts: [{ text: note }] }],
    tools: [],
    toolMode: 'NONE',
    signal: limited
  }));
  return response.text;
}
