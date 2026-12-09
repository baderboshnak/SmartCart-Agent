import { basketLinkResponse } from '@/lib/server/basket-link';

export const runtime = 'nodejs';

export function POST(request: Request): Promise<Response> {
  return basketLinkResponse(request, true);
}
