export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs' || process.env.NEXT_PHASE === 'phase-production-build' ||
      process.env.VERCEL || !process.env.MONGODB_URI) return;
  const { startPublishedPriceRefresh } = await import('@/lib/server/published-price-refresh');
  startPublishedPriceRefresh();
}
