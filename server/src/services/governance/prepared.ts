/** Kept in its own module (no kind handler imports) so kind modules can import it without an import cycle. */
import { listAdapterModels } from "../../adapters/registry.js";

/**
 * Native data a kind reads before the request transaction opens, never while the company lock is held:
 * native adapter model lists can run discovery (claude_local listModels), which must not keep the lock
 * and the transaction open. resolveTarget checks against these lists and re-reads nothing slow.
 */
export interface KindPrepared {
  adapterModels: ReadonlyMap<string, ReadonlyArray<{ id: string }>>;
}

/** Native adapter model lists for the given types, read outside any transaction. A failed or empty discovery is an empty list. */
export async function prefetchAdapterModels(types: Iterable<string>): Promise<KindPrepared> {
  const adapterModels = new Map<string, ReadonlyArray<{ id: string }>>();
  for (const type of new Set(types)) {
    try {
      adapterModels.set(type, await listAdapterModels(type));
    } catch {
      adapterModels.set(type, []);
    }
  }
  return { adapterModels };
}
