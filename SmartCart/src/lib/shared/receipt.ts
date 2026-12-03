import { z } from 'zod';

const money = z.number().min(0).max(100_000).describe('Amount in Israeli shekels, as written.');

const line = z.object({
  name: z.string().trim().min(1).max(150),
  barcode: z.string().regex(/^\d{5,18}$/u).optional(),
  quantity: z.number().positive().max(1_000),
  unit: z.enum(['units', 'kg', 'g']).optional(),
  netTotalIls: money.optional().describe('Net line total after any explicit product discounts. Never substitute the unit price here.'),
  unitPriceIls: money.optional(),
  discountIls: money.optional().describe('Explicit same-product discount to subtract when netTotalIls is absent.'),
  promotion: z.object({
    label: z.string().trim().min(1).max(130),
    quantity: z.number().int().min(2).max(100),
    totalIls: money
  }).optional().describe('Explicit quantity and bundle price shown for this product on the order confirmation.')
});

export const ReceiptDocumentSchema = z.object({
  orderNumber: z.string().trim().min(1).max(45).optional().describe('Only the order number, never a receipt number or payment reference.'),
  retailer: z.enum(['shufersal', 'rami_levy']).optional(),
  sourceText: z.string().trim().min(1).max(2_000).optional().describe('Verbatim evidence for this document from the current message when typed. Omit for facts read from an attached photo.'),
  hasUnallocatedDiscount: z.boolean().optional().describe('There is a discount or adjustment whose product is unclear.'),
  lines: z.array(line).min(1).max(45)
});

type ReceiptDocument = z.infer<typeof ReceiptDocumentSchema>;
export type ReceiptReview = {
  order?: Omit<ReceiptDocument, 'sourceText'>;
  receipt?: Omit<ReceiptDocument, 'sourceText'>;
};
