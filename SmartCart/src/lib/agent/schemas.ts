import { z } from 'zod';
import { requestUnit } from '@engine/smartcart-request-coverage.mjs';
import { QUANTITY_UNITS, BASKET_CHOICE_MODES } from '@/lib/shared/types';
import { MOVE_IN_SUPPLIES } from '@/lib/shared/move-in';
import { MAX_COMPARED_STORES } from '@/lib/catalog/production-stores';
import { ReceiptDocumentSchema } from '@/lib/shared/receipt';

export const MAX_MESSAGE_CHARS = 2000;
const quote = z.string().trim().min(1).max(300);
const itemId = z.string().trim().min(1).max(64);

export const QuantitySchema = z.object({
  amount: z.number().min(0).max(100_000).describe('Total amount, or the lower bound of a range. Use 0 with unit "unspecified" when the customer gave no amount.'),
  unit: z.enum(QUANTITY_UNITS).describe('l, ml, kg, g, units, a container (bottle, can, carton, loaf, bag, roll, capsule), pack for a number of sale packages ("2 packs", "שתי חבילות", "a box"), or unspecified.'),
  maxAmount: z.number().positive().max(100_000).optional().describe('Upper bound in the same unit. Only for an explicit range such as "2-3 liters".')
});

export const ConstraintEvidenceSchema = z.object({
  type: z.enum(['REQUIREMENT', 'PREFERENCE']).describe('REQUIREMENT unless the wording makes it optional ("preferably", "ideally", "if possible", "עדיף").'),
  kind: z.enum(['BRAND', 'OTHER']),
  sourceText: z.string().trim().min(1).max(80).describe('The qualifier copied verbatim from the item sourceText, without cue words like "only" or "preferably".')
});

export const ExtractedItemSchema = z.object({
  sourceText: z.string().trim().min(1).max(300).describe('The complete phrase for this item copied verbatim from requestText, including its amount and every qualifier, e.g. "2 liters of 3% milk, preferably Tnuva".'),
  product: z.string().trim().min(1).max(80).describe('The product identity words copied verbatim from sourceText, without amount, brand or optional attributes, e.g. "milk". Keep flavor, type or processed-form words that say which product it is, e.g. "condensed milk", "חלב בטעם וניל".'),
  coreSearchTerm: z.string().trim().min(1).max(40).describe('The product\'s own Hebrew catalog name without brand or qualifiers: "חלב" for 3% milk, "מוצרלה" for shredded mozzarella, "ספגטי" for spaghetti. Never a broader category or a substitute.'),
  searchTerms: z.array(z.string().trim().min(1).max(40)).max(5).optional().describe('Other Hebrew names or spellings of the same product that improve recall. Never substitutes.'),
  constraintEvidence: z.array(ConstraintEvidenceSchema).max(8).optional().describe('EVERY explicit qualifier of this item: percentages, forms (shredded, sliced), dietary claims, brands, per-container sizes. Empty only for an unqualified item.'),
  quantity: QuantitySchema
});

export const RecipeIngredientSchema = z.object({
  name: z.string().trim().min(1).max(80).describe('A specific grocery or ingredient, such as wheat flour or sparkling water.'),
  coreSearchTerm: z.string().trim().min(1).max(40).describe('The ingredient\'s own Hebrew catalog name, e.g. "קמח", "שמרים", "רוטב עגבניות", "מוצרלה", "פרמזן" for parmesan. Never a category ("גבינה", "פסטה") or a substitute.'),
  searchTerms: z.array(z.string().trim().min(1).max(40)).max(5).optional().describe('Other Hebrew names or spellings of the same ingredient. Never substitutes.'),
  quantity: z.object({
    amount: z.number().min(0).max(100_000),
    unit: z.enum(QUANTITY_UNITS)
  }).describe('Realistic total amount to buy for all servings, in shop units (g, kg, ml, l, units, or pack for a number of whole packages). Kitchen measures such as tbsp, cup or clove are not shop units: use unit "unspecified" with amount 0 for them and for pantry items where one package is enough.'),
  optional: z.boolean().optional().describe('true for garnishes or extras; optional ingredients are listed but not added to the cart.'),
  requirements: z.array(z.string().trim().min(1).max(60)).max(4).optional().describe('Only constraints the customer stated, copied from requestText (e.g. "vegan").'),
  preferences: z.array(z.string().trim().min(1).max(60)).max(4).optional(),
  note: z.string().max(200).optional()
});

export const RecipeSchema = z.object({
  dish: z.string().trim().min(1).max(80).describe('Short title for the meal, occasion or shopping goal.'),
  servings: z.number().int().min(1).max(100).describe('Number of people or servings the plan is for. Set the individual purchase quantities on the groceries.'),
  servingsSource: z.enum(['EXPLICIT', 'ASSUMED']).describe('EXPLICIT only when the customer stated the number of people or servings.'),
  ingredients: z.array(RecipeIngredientSchema).min(1).max(30),
  notes: z.string().max(300).optional().describe('Brief assumption used to estimate how much to buy.')
});

export const ConstraintSchema = z.object({
  value: z.string().trim().min(1).max(60).describe('The constraint as the customer wrote it, e.g. "Tnuva" or "3%".'),
  type: z.enum(['REQUIREMENT', 'PREFERENCE']),
  kind: z.enum(['BRAND', 'OTHER']).optional()
});

const userQuote = quote.describe('Exact words from the customer\'s latest message that ask for this change.');
const requestText = z.string().trim().min(1).max(MAX_MESSAGE_CHARS).describe('Copy the shopping clause with all its items and qualifiers. Exclude separate sentences about budget, comparison and delivery. When resuming use "Request awaiting clarification".');

// One schema per cart action. Gemini gets each as its own small tool with only the fields
// that action needs: one flat schema with every field optional made it misplace fields.
export const AddItemsArgsSchema = z.object({
  requestText,
  items: z.array(ExtractedItemSchema).min(1).max(40).describe('One entry per product in requestText, in the same order.')
});
/** addItems as validated: Gemini sometimes sends one product's fields without the items list. */
export const AddItemsInputSchema = z.preprocess(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'items' in value) return value;
  const { requestText: text, ...rest } = value as Record<string, unknown>;
  if (!('product' in rest) && !('sourceText' in rest)) return value;
  return { requestText: text ?? rest.sourceText, items: [rest] };
}, AddItemsArgsSchema);
export const AddRecipeArgsSchema = z.object({ requestText, recipe: RecipeSchema });

const applianceEvidence = z.object({
  present: z.boolean(),
  quote: quote.describe('Verbatim phrase stating whether the appliance is present, including any negation.')
});

export const MoveInBasketArgsSchema = z.object({
  requestText,
  planId: itemId.optional().describe('Existing move-in plan ID for corrections. Omit only when creating the first-day basket.'),
  owned: z.array(z.object({
    supply: z.enum(MOVE_IN_SUPPLIES),
    present: z.boolean(),
    quote: quote.describe('Exact phrase stating whether the customer has this supply.')
  })).max(12).optional(),
  dishwasher: applianceEvidence.optional(),
  washingMachine: applianceEvidence.optional()
});

export const ReviewReceiptArgsSchema = z.object({
  requestText,
  order: ReceiptDocumentSchema.optional().describe('Groceries and offers on the ORDER confirmation. Omit when absent or unreadable.'),
  receipt: ReceiptDocumentSchema.optional().describe('Groceries and actual charges on the final RECEIPT. Omit when absent or unreadable.')
});

export const CompareBasketPromotionsArgsSchema = z.object({
  example: z.object({
    evidence: quote.describe('Exact customer wording giving the two quantities and prices. Use only for a numerical example or an offer the customer reports in the latest message, never for prices from earlier answers.'),
    product: z.string().trim().min(1).max(80),
    count: z.number().int().min(1).max(100),
    unitPriceIls: z.number().positive().max(10_000),
    bundleCount: z.number().int().min(2).max(100),
    bundleIls: z.number().positive().max(10_000)
  }).optional()
});

const MenuMealSchema = z.object({
  dish: RecipeSchema.shape.dish,
  ingredients: RecipeSchema.shape.ingredients.describe('The amount used by this dish only. Use units for tortillas or other individually countable pieces.')
});

const menuServings = {
  servings: RecipeSchema.shape.servings,
  servingsSource: RecipeSchema.shape.servingsSource
};

export const MealMenuArgsSchema = z.object({
  requestText,
  title: z.string().trim().min(1).max(80),
  ...menuServings,
  meals: z.array(MenuMealSchema.extend({
    servingGroup: z.enum(['sharedBase', 'separateTopping']).optional().describe('For one shared meal, label the base and each topping served separately. Leave unset for distinct meals.')
  })).min(2).max(6)
});

export const TravelBreakfastArgsSchema = z.object({
  requestText,
  ...menuServings,
  dish: RecipeSchema.shape.dish.describe('The one-handed breakfast the customer can prepare the night before.'),
  ingredients: RecipeSchema.shape.ingredients.describe('Groceries for the food only.'),
  eveningPrep: z.string().trim().min(1).max(300).describe('In the customer language, say what to prepare at night and how to pack it to eat with one hand.'),
  drink: RecipeIngredientSchema.omit({ optional: true }).extend({
    quantity: z.object({
      amount: z.number().int().min(1).max(100),
      unit: z.enum(['bottle', 'can', 'carton'])
    }).describe('Single-serving containers that can be drunk from directly, without a cup.')
  })
});

export const CompareProduceWasteArgsSchema = z.object({
  requestText,
  ...menuServings,
  produce: RecipeIngredientSchema.shape.coreSearchTerm.describe('The Hebrew search term for the produce the customer tends to waste. Use this exact term and the same ingredient name in both meals.'),
  firstMeal: MenuMealSchema.describe('One complete meal. Specify the estimated amount of the produce consumed in grams or kilograms.'),
  secondMeal: MenuMealSchema.describe('A second complete meal that uses more of the same purchase. Use the same produce identity and constraints as in firstMeal.')
});

const PerGuestIngredientSchema = RecipeIngredientSchema.omit({ optional: true }).extend({
  quantity: z.object({ amount: z.number().positive().max(1_000), unit: z.enum(['g', 'kg', 'ml', 'l', 'units']) })
    .describe('Amount consumed per guest before rounding to retail packages.')
});

export const CreateToppingPollArgsSchema = z.object({
  requestText,
  title: z.string().trim().min(1).max(80).describe('Short name for the group meal in the customer language.'),
  base: z.array(PerGuestIngredientSchema).min(1).max(12).describe('Shared base groceries and quantities per participating guest.'),
  toppings: z.array(PerGuestIngredientSchema).min(2).max(8).describe('Distinct toppings guests can choose. Use a short name in the customer language and Hebrew catalog terms.')
});

export const FindRememberedProductArgsSchema = z.object({
  requestText,
  searchTerms: z.array(z.string().trim().min(1).max(48)).min(1).max(6)
    .describe('Hebrew catalog phrases, best first. Include both specific phrases and plausible product categories.'),
  refinementTerms: z.array(z.string().trim().min(1).max(48)).min(1).max(4).optional()
    .describe('Hebrew phrases prioritizing the newest clue. Prefer phrases combining the food type and filling.'),
  reference: z.number().int().min(1).max(3).optional().describe('Number of a photo the customer referred to in their latest message.'),
  question: z.string().trim().min(1).max(160).describe('One question in the reply language that distinguishes possibilities, such as the filling, wafer texture or brand.')
});

// Kitchen measures have no shop package, so one package is bought ("2 tbsp oil" = one bottle).
const KITCHEN_MEASURE = /^(?:tsp|teaspoons?|tbsps?|tablespoons?|cups?|cloves?|pinch(?:es)?|dash(?:es)?|sprigs?|bunch(?:es)?|slices?|handfuls?|to taste|כפית|כפיות|כף|כפות|כוס|כוסות|שן|שיני|קורט|צרור|פרוסה|פרוסות|ملعقة|ملاعق|كوب|أكواب|فص|فصوص|رشة|حزمة|شريحة|شرائح)$/iu;
const PIECES = /^(?:piece|pieces|pc|pcs|whole|יחידה|יחידות|قطعة|قطع)$/iu;

/**
 * Gemini sometimes answers with the customer's own unit word ("jar", "grams") instead of one from the
 * list. The word has one meaning, so the call is read with it instead of being sent back.
 * A cup in a recipe is a kitchen measure, which addRecipe reads itself.
 */
export function withShopUnits(value: unknown, inRecipe = false): unknown {
  if (Array.isArray(value)) return value.map(entry => withShopUnits(entry, inRecipe));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key,
    key === 'unit' && typeof entry === 'string' && !(QUANTITY_UNITS as readonly string[]).includes(entry) && !(inRecipe && KITCHEN_MEASURE.test(entry.trim()))
      ? requestUnit(entry) ?? entry : withShopUnits(entry, inRecipe || key === 'recipe')]));
}

/** addRecipe as validated: kitchen measures and piece counts are mapped to shop units. */
export const AddRecipeInputSchema = z.preprocess(value => {
  const recipe = (value as { recipe?: { ingredients?: unknown } } | null)?.recipe;
  if (!recipe || !Array.isArray(recipe.ingredients)) return value;
  const ingredients = recipe.ingredients.map(ingredient => {
    const quantity = (ingredient as { quantity?: { amount?: unknown; unit?: unknown } } | null)?.quantity;
    const unit = typeof quantity?.unit === 'string' ? quantity.unit.trim() : '';
    if (KITCHEN_MEASURE.test(unit)) return { ...(ingredient as object), quantity: { amount: 0, unit: 'unspecified' } };
    if (PIECES.test(unit)) return { ...(ingredient as object), quantity: { amount: quantity?.amount, unit: 'units' } };
    return ingredient;
  });
  return { ...(value as object), recipe: { ...recipe, ingredients } };
}, AddRecipeArgsSchema);
export const RemoveItemsArgsSchema = z.object({ itemIds: z.array(itemId).min(1).max(40).describe('itemId values from the current cart.'), userQuote });
export const SetQuantityArgsSchema = z.object({ itemId, quantity: QuantitySchema, userQuote });
export const ResizeShoppingPlanArgsSchema = z.object({
  planId: itemId.describe('The existing shopping plan ID from the current cart.'),
  servings: z.number().int().min(1).max(100).describe('The new number of people or servings stated by the customer.'),
  userQuote: quote.describe('The shortest exact phrase in the latest message that gives the new headcount, such as "for 10" or "10 people".'),
  quantities: z.array(z.object({ itemId, quantity: QuantitySchema })).min(1).max(40)
    .describe('New total purchase amounts for each current item belonging to this plan, using its existing itemId. Include every current item in the plan once.')
});
export const SetConstraintsArgsSchema = z.object({
  itemId,
  constraints: z.array(ConstraintSchema).max(10).describe('The item\'s complete list of requirements and preferences after the change.'),
  userQuote
});
export const SetSearchTermsArgsSchema = z.object({
  itemId,
  searchTerms: z.array(z.string().trim().min(1).max(60)).min(1).max(6).describe('Hebrew catalog names for the product itself, without brand or qualifiers. Never a broader category or a substitute.')
});
export const ReplaceProductArgsSchema = z.object({
  itemId, productId: z.string().trim().min(1).max(180).describe('The id of a product from searchProducts results.'), userQuote
});
export const ResetProductArgsSchema = z.object({ itemId, userQuote });
export const SetModeArgsSchema = z.object({ mode: z.enum(BASKET_CHOICE_MODES), userQuote });
export const SetBudgetArgsSchema = z.object({
  budgetIls: z.number().positive().max(100_000).optional().describe('Maximum basket total in shekels. Omit to remove the budget.'),
  budgetExclusive: z.boolean().optional().describe('true for "under" or "less than": the total must stay below the amount.'),
  userQuote
});
export const SelectStoreArgsSchema = z.object({
  storeKey: z.string().trim().max(120).describe('A storeKey from compareStores, "split" to buy from several stores, or "" for the recommended store.'),
  userQuote
});
const comparedStores = z.array(z.string().trim().min(1).max(120)).min(1).max(MAX_COMPARED_STORES)
  .describe(`The complete new list: 1 to ${MAX_COMPARED_STORES} storeKeys from the catalog. Include the stores compared now that the customer keeps.`);
export const SetComparedStoresArgsSchema = z.object({ storeKeys: comparedStores, userQuote });
export const ClearCartArgsSchema = z.object({ userQuote });
export const OfferBasketTransferArgsSchema = z.object({
  storeKey: z.string().trim().max(120).optional().describe('The storeKey of the store the customer named. Omit it when they named none.')
});

/** Strict per-operation validation, shared by the per-action tools and the batched updateCart. */
export const CartOperationSchema = z.discriminatedUnion('op', [
  AddItemsArgsSchema.extend({ op: z.literal('add_items') }),
  AddRecipeArgsSchema.extend({ op: z.literal('add_recipe') }),
  ResizeShoppingPlanArgsSchema.extend({ op: z.literal('resize_plan') }),
  RemoveItemsArgsSchema.extend({ op: z.literal('remove_items') }),
  SetQuantityArgsSchema.extend({ op: z.literal('set_quantity') }),
  SetConstraintsArgsSchema.extend({ op: z.literal('set_constraints') }),
  SetSearchTermsArgsSchema.extend({ op: z.literal('set_search_terms') }),
  ReplaceProductArgsSchema.extend({ op: z.literal('replace_product') }),
  ResetProductArgsSchema.extend({ op: z.literal('reset_product') }),
  SetModeArgsSchema.extend({ op: z.literal('set_mode') }),
  SetBudgetArgsSchema.extend({ op: z.literal('set_budget') }),
  SelectStoreArgsSchema.extend({ op: z.literal('select_store') }),
  SetComparedStoresArgsSchema.extend({ op: z.literal('set_stores') }),
  ClearCartArgsSchema.extend({ op: z.literal('clear') })
]);

export type CartOperationInput = z.infer<typeof CartOperationSchema>;

export const UpdateCartArgsSchema = z.object({ operations: z.array(CartOperationSchema).min(1).max(10) });

/** Flat schema for the model: one object with an op discriminator and optional fields. */
const FlatOperationSchema = z.object({
  op: z.enum(['add_items', 'add_recipe', 'resize_plan', 'remove_items', 'set_quantity', 'set_constraints', 'set_search_terms', 'replace_product', 'reset_product', 'set_mode', 'set_budget', 'select_store', 'set_stores', 'clear'])
    .describe('add_items: requestText+items. add_recipe: requestText+recipe. resize_plan: planId+servings+quantities+userQuote. remove_items: itemIds+userQuote. set_quantity: itemId+quantity+userQuote. set_constraints: itemId+constraints (the complete new list)+userQuote. set_search_terms: itemId+searchTerms. replace_product: itemId+productId (a product id from searchProducts results)+userQuote. reset_product: itemId+userQuote (SmartCart chooses the product again). set_mode: mode+userQuote. set_budget: budgetIls(+budgetExclusive; omit budgetIls to remove)+userQuote. select_store: storeKey ("" for the recommendation, "split" to buy in several stores)+userQuote. set_stores: storeKeys (every store to compare)+userQuote. clear: userQuote.'),
  requestText: requestText.optional(),
  items: z.array(ExtractedItemSchema).max(40).optional(),
  recipe: RecipeSchema.optional(),
  planId: itemId.optional(),
  servings: z.number().int().min(1).max(100).optional(),
  quantities: ResizeShoppingPlanArgsSchema.shape.quantities.optional(),
  itemIds: z.array(itemId).max(40).optional(),
  itemId: itemId.optional(),
  quantity: QuantitySchema.optional(),
  constraints: z.array(ConstraintSchema).max(10).optional().describe('The item\'s complete constraint list after the change.'),
  searchTerms: z.array(z.string().trim().min(1).max(60)).max(6).optional(),
  productId: z.string().max(180).optional().describe('For replace_product: the id of a product from searchProducts results.'),
  mode: z.enum(BASKET_CHOICE_MODES).optional(),
  budgetIls: z.number().positive().max(100_000).optional(),
  budgetExclusive: z.boolean().optional(),
  storeKey: z.string().max(120).optional(),
  storeKeys: comparedStores.optional(),
  userQuote: userQuote.optional()
});

export const UpdateCartDeclarationSchema = z.object({ operations: z.array(FlatOperationSchema).min(1).max(10) });

export const EmptyArgsSchema = z.object({});

export const SearchProductsArgsSchema = z.object({
  itemIds: z.array(itemId).max(20).optional().describe('Cart items to search with their stored Hebrew search terms (full recall, used by matching).'),
  query: z.array(z.string().trim().min(1).max(60)).max(6).optional().describe('Free Hebrew phrases to explore the catalog, e.g. ["משקה שיבולת שועל"].'),
  storeKeys: z.array(z.string().trim().min(1).max(120)).max(10).optional()
}).refine(args => Boolean(args.itemIds?.length || args.query?.length), 'Provide itemIds or query.');

export const SearchProductsDeclarationSchema = z.object({
  itemIds: z.array(itemId).max(20).optional().describe('Cart items to search with their stored Hebrew search terms (full recall, used by matching).'),
  query: z.array(z.string().trim().min(1).max(60)).max(6).optional().describe('Free Hebrew phrases to explore the catalog, e.g. ["משקה שיבולת שועל"].'),
  storeKeys: z.array(z.string().trim().min(1).max(120)).max(10).optional()
});

export const ItemIdsArgsSchema = z.object({
  itemIds: z.array(itemId).min(1).max(20).describe('Cart item ids from getCurrentCart or updateCart.')
});

export const ExplainArgsSchema = z.object({
  itemId: itemId.optional().describe('Explain one item; omit to explain the whole recommendation.')
});

export const ClarificationArgsSchema = z.object({
  question: z.string().trim().min(5).max(400).describe('One short message that asks for every missing detail together.'),
  options: z.array(z.string().trim().min(1).max(80)).max(4).optional().describe('Up to 4 short suggested answers.')
});

export const ShoppingAnswersArgsSchema = z.object({
  atHome: z.array(z.number().int().min(1).max(50)).max(50).optional().describe('Numbers the customer still has at home. Use an empty list if they ask to buy everything. Omit if they did not answer the pantry question.'),
  cart: z.enum(['append', 'replace', 'keep']).optional().describe('Only if they said where the new items go: append to the current cart, replace it with a new one, or keep it unchanged and add nothing.'),
  choice: z.number().int().min(1).max(6).optional().describe('Number of the listed choice they picked. Omit if they did not say.')
});

export const ShoppingChoicesArgsSchema = z.object({
  requestText,
  topic: z.string().trim().min(1).max(70).describe('A stable English key for this dish or product goal, such as pizza or sugar-free candy. Reuse a matching saved topic exactly.'),
  kind: z.enum(['recipe', 'product']),
  previousChoiceTranslation: z.object({
    title: z.string().trim().min(1).max(75),
    description: z.string().trim().min(1).max(260)
  }).describe('Translate the saved choice title and description faithfully if they are in another language.').optional(),
  options: z.array(z.object({
    title: z.string().trim().min(1).max(75).describe('A short shopping choice in the customer’s reply language.'),
    description: z.string().trim().min(1).max(150).describe('Briefly explain, in the customer’s reply language, the method or products that make this option different.'),
    productId: z.string().trim().min(1).max(180).optional().describe('An exact offer ID returned by searchProducts for a specific product choice.'),
    ingredients: z.array(z.string().trim().min(1).max(60)).max(15).optional().describe('Required for a recipe: every product it needs, as exact Hebrew catalog product types such as קמח, שמרים, רוטב עגבניות, מוצרלה. SmartCart asks which are at home together with the choice.')
  })).max(4).describe('Two to four genuine alternatives. For a topic with a saved choice, give two or three that differ from it. SmartCart adds the saved choice itself.').optional()
});

export const PhotoMealArgsSchema = z.object({
  requestText,
  dish: z.string().trim().min(1).max(85).describe('The likely dish, phrased as a possibility when uncertain.'),
  visible: z.array(z.string().trim().min(1).max(100)).max(8).describe('Only ingredients or features actually visible in the photo. May be empty.'),
  assumptions: z.array(z.string().trim().min(1).max(130)).min(1).max(6).describe('Uncertain details or choices for the home version, such as a sauce or cooking method.'),
  options: ShoppingChoicesArgsSchema.shape.options
});

export const RememberBrandArgsSchema = z.object({
  productQuote: quote.describe('Words from the customer’s latest message that identify the specific product type this applies to.'),
  coreSearchTerm: z.string().trim().min(1).max(60).describe('The exact product type in Hebrew as it is searched in the catalog, such as שוקולד.'),
  brand: z.string().trim().min(1).max(60).describe('The brand as the customer wrote it.'),
  type: z.enum(['REQUIREMENT', 'PREFERENCE']).describe('REQUIREMENT only for exclusive wording such as “only” or “רק”.')
});

export const RememberPantryArgsSchema = z.object({
  userQuote: quote.describe('Exact user clause saying these products are already at home, already bought, or used up.'),
  inStock: z.boolean().describe('True for goods the user has or bought, false when they say they no longer have them.'),
  items: z.array(z.object({
    name: z.string().trim().min(1).max(100).describe('Product wording copied from userQuote.'),
    coreSearchTerm: z.string().trim().min(1).max(60).describe('Canonical exact product type in Hebrew, such as פסטה or רוטב עגבניות.')
  })).min(1).max(15)
});

export const CompareCheaperArgsSchema = z.object({
  conditionalQuote: quote.optional().describe('Exact words authorizing a switch to cheaper products if the basket exceeds the budget. Omit for a preview.')
});

export const RestoreCartArgsSchema = z.object({
  userQuote: quote.describe('Exact words asking to restore the previous cart.'),
  excludeSnacksQuote: quote.optional().describe('Exact words explicitly asking to remove snack products from that cart.')
});

const ALLOWED_KEYWORDS = new Set([
  'type', 'properties', 'required', 'items', 'enum', 'description', 'minItems', 'maxItems',
  'minimum', 'maximum', 'minLength', 'maxLength', 'anyOf', 'title'
]);

function sanitize(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitize);
  if (!node || typeof node !== 'object') return node;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && value && typeof value === 'object') {
      output.properties = Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, sanitize(schema)]));
    } else if (ALLOWED_KEYWORDS.has(key)) {
      output[key] = sanitize(value);
    }
  }
  return output;
}

/** Convert a Zod schema to the JSON Schema subset that Gemini function declarations accept. */
export function toGeminiSchema(schema: z.ZodType): Record<string, unknown> {
  return sanitize(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })) as Record<string, unknown>;
}
