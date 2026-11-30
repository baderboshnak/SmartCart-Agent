import { supplierProducts } from '@/lib/catalog/supplier-products';
import { getDb } from '@/lib/db/mongodb';
import { errorResponse } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Redirect to the product's photo on the store's own website. */
export async function GET(request: Request): Promise<Response> {
  try {
    const productId = new URL(request.url).searchParams.get('id');
    if (!productId || productId.length > 180) return new Response(null, { status: 400 });
    const db = await getDb();
    await requireSession(db, request);
    const photo = (await supplierProducts(db, [productId]))[productId]?.imageUrl;
    if (!photo) return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, max-age=300' } });
    return new Response(null, {
      status: 302,
      headers: { Location: photo, 'Cache-Control': 'private, max-age=3600', 'Referrer-Policy': 'no-referrer' }
    });
  } catch (error) {
    return errorResponse(error);
  }
}
