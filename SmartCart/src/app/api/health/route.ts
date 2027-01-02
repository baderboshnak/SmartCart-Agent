import { countProducts } from '@/lib/db/products.repository';
import { getDb, pingDatabase } from '@/lib/db/mongodb';
import { findStores } from '@/lib/db/stores.repository';
import { activeStoreKeys, PRICES_OLD_AFTER_MS } from '@/lib/catalog/production-stores';
import { errorResponse, json } from '@/lib/server/http';
import { geminiConfigured } from '@/lib/server/services';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Database connectivity, and how current each store's prices are. Never includes credentials. */
export async function GET(): Promise<Response> {
  try {
    const db = await getDb();
    await pingDatabase(db);
    const keys = activeStoreKeys();
    const [products, stores] = await Promise.all([countProducts(db, keys ? { storeKey: { $in: keys } } : {}), findStores(db)]);
    return json({
      ok: true,
      database: 'connected',
      products,
      stores: stores.map(({ _id, displayName, productCount, refresh }) => ({
        storeKey: _id, name: displayName, products: productCount, pricesReadAt: refresh?.checkedAt ?? null,
        pricesOld: !refresh?.checkedAt || Date.now() - refresh.checkedAt.getTime() > PRICES_OLD_AFTER_MS,
        ...(refresh?.failure ? { failure: refresh.failure } : {})
      })),
      geminiConfigured: geminiConfigured()
    });
  } catch (error) {
    return errorResponse(error);
  }
}
