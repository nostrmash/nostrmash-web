export type CacheClass = "static" | "shortTtl" | "requestTime";

export const CACHE_REVALIDATE_SECONDS: Record<CacheClass, number | false> = {
  static: 60 * 60 * 24,
  shortTtl: 60,
  requestTime: false,
};
