import { timingSafeEqual } from 'node:crypto';
import { refreshPublishedPrices } from '@/lib/catalog/refresh-prices';
import { getDb } from '@/lib/db/mongodb';
import { errorResponse, json } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return new Response(null, { status: 404 });
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(request.headers.get('authorization') ?? '');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return new Response(null, { status: 401 });
  try {
    return json({ stores: await refreshPublishedPrices(await getDb()) });
  } catch (error) {
    return errorResponse(error);
  }
}
