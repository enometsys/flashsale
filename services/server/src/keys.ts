/** Redis key layout for a single sale. All keys are namespaced by sale id. */
export interface SaleKeys {
  meta: string;
  stock: string;
  buyers: string;
  stream: string;
}

export function saleKeys(saleId: string): SaleKeys {
  return {
    meta: `sale:${saleId}:meta`,
    stock: `sale:${saleId}:stock`,
    buyers: `sale:${saleId}:buyers`,
    stream: `sale:${saleId}:orders`,
  };
}
