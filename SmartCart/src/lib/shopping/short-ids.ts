import type { CallModel } from '@engine/smartcart-matcher.mjs';

const PRODUCTS = '\nProducts: ';

/**
 * Shows Gemini the products as "p1", "p2" and so on. It copies each product's id into its answer, and the
 * catalog's ids ("rami_levy:7290058140886:001:039:7290000066318") take longer to write than the answer itself.
 */
export function withShortIds(callModel: CallModel): CallModel {
  return async ({ prompt, declaration }) => {
    const start = prompt.lastIndexOf(PRODUCTS);
    if (start === -1) return callModel({ prompt, declaration });
    const products = JSON.parse(prompt.slice(start + PRODUCTS.length)) as Array<{ id: string }>;
    const short = new Map(products.map(({ id }, index) => [id, `p${index + 1}`]));
    const long = new Map([...short].map(([id, name]) => [name, id]));
    // A repeated question also names the products whose answer was wrong. One id can be the start of another.
    let question = prompt.slice(0, start);
    for (const id of [...short.keys()].sort((a, b) => b.length - a.length)) question = question.replaceAll(id, short.get(id)!);
    const list = JSON.stringify(products.map(product => ({ ...product, id: short.get(product.id) })));
    const answer = await callModel({ prompt: question + PRODUCTS + list, declaration }) as { decisions?: unknown } | null;
    if (!Array.isArray(answer?.decisions)) return answer;
    return { ...answer, decisions: answer.decisions.map(decision => ({ ...decision, id: long.get(decision?.id) ?? decision?.id })) };
  };
}
