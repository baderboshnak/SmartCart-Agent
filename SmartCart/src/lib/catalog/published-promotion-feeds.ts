import { isRecentPromotionFile, parseFixedPriceBundlePromotions, parseShufersalBundlePromotions, type BundlePromotion } from './bundle-promotions';
import { listCarrefourFiles, listCerberusFiles, listShufersalFiles, readPublishedXml, type PublishedFile } from './published-file-sources';

const FILE_LIMIT = 32 * 1024 * 1024;

// Carrefour's online catalog uses branch 530, while its promotion files use 471.
const carrefourBranch = ['7290055700007', '001', '471'] as const;
const keshetBranch = ['7290785400000', '001', '016'] as const;

function promotionFiles(files: PublishedFile[], branch: readonly string[]) {
  const pattern = new RegExp(`^Promo(Full)?${branch.join('-')}-(\\d{8}-\\d{6})\\.gz$`, 'u');
  return files.flatMap(file => {
    const match = pattern.exec(file.name);
    return match ? [{ ...file, full: Boolean(match[1]), timestamp: match[2]! }] : [];
  }).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

async function shufersalPromotions(storeKey: string) {
  const [, chain, subchain, store] = storeKey.split(':');
  const signal = AbortSignal.timeout(10_000);
  const [fullFiles, updates] = await Promise.all([4, 3].map(category => listShufersalFiles(store!, category, signal)));
  const files = promotionFiles([...fullFiles!, ...updates!], [chain!, subchain!.padStart(3, '0'), store!.padStart(3, '0')]);
  const full = files.findLast(file => file.full);
  if (!full || !isRecentPromotionFile(full.timestamp.slice(0, 8))) return null;
  const delta = files.findLast(file => !file.full && file.timestamp >= full.timestamp);
  const documents = await Promise.all([full, ...(delta ? [delta] : [])].map(async file => readPublishedXml(await file.download())));
  return parseShufersalBundlePromotions(documents, storeKey);
}

async function readBranchPromotions(branch: readonly string[], listing: PublishedFile[]) {
  const files = promotionFiles(listing, branch);
  const full = files.findLast(file => file.full);
  if (!full || !isRecentPromotionFile(full.timestamp.slice(0, 8))) return null;
  const selected = [full, ...files.filter(file => !file.full && file.timestamp >= full.timestamp)];
  const documents: string[] = [];
  let size = 0;
  for (let offset = 0; offset < selected.length; offset += 4) {
    const batch = await Promise.all(selected.slice(offset, offset + 4).map(async file => readPublishedXml(await file.download())));
    size += batch.reduce((total, document) => total + document.length, 0);
    if (size > FILE_LIMIT) throw new Error('The store promotion feed is too large.');
    documents.push(...batch);
  }
  return parseFixedPriceBundlePromotions(documents, branch);
}

const branchReaders = new Map([
  [`carrefour:${carrefourBranch[0]}:${carrefourBranch[1]}:530`, async () =>
    readBranchPromotions(carrefourBranch, await listCarrefourFiles(AbortSignal.timeout(10_000)))],
  [`keshet_teamim:${keshetBranch.join(':')}`, async () =>
    readBranchPromotions(keshetBranch, await listCerberusFiles('Keshet', [`${keshetBranch.join('-')}-`], AbortSignal.timeout(10_000)))]
]);
const shufersalStore = /^shufersal:\d{4,18}:\d{1,6}:\d{1,6}$/u;
const cache = new Map<string, { expires: number; ready: Promise<Map<string, BundlePromotion[]> | null> }>();

export function publishedBundlePromotions(storeKey: string, fresh = false): Promise<Map<string, BundlePromotion[]> | null> {
  const readBranch = branchReaders.get(storeKey);
  if (!readBranch && !shufersalStore.test(storeKey)) return Promise.resolve(null);
  const cached = cache.get(storeKey);
  if (!fresh && cached && cached.expires > Date.now()) return cached.ready;
  const ready = (readBranch ? readBranch() : shufersalPromotions(storeKey)).catch(() => null);
  if (cache.size >= 12) cache.delete(cache.keys().next().value!);
  cache.set(storeKey, { expires: Date.now() + 3 * 60_000, ready });
  return ready;
}
