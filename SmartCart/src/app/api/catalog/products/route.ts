import { z } from 'zod';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import { getDb } from '@/lib/db/mongodb';
import { errorResponse, json } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const Ids = z.string().trim().min(1).max(8_000)
  .transform(value => [...new Set(value.split(',').map(id => id.trim()).filter(Boolean))])
  .pipe(z.array(z.string().max(180)).min(1).max(40));

/** The stores' own names, photos and pages for catalog products (?ids=a,b,c). */
export async function GET(request: Request): Promise<Response> {
  try {
    const ids = Ids.parse(new URL(request.url).searchParams.get('ids') ?? '');
    const db = await getDb();
    await requireSession(db, request);
    return json({ products: await supplierProducts(db, ids) });
  } catch (error) {
    return errorResponse(error);
  }
}
