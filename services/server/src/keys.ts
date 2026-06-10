// Re-exported from the shared SDK so the server, consumer, and tests all derive
// Redis keys (with their `{saleId}` hash tag) from one place.
export { saleKeys, type SaleKeys } from '@flashsale/contracts';
