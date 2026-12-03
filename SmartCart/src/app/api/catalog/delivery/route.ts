import { deliveryFees } from '@/lib/catalog/delivery-fees';
import { json } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return json(await deliveryFees());
}
