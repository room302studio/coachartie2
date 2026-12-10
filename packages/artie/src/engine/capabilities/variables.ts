// Read side of the global variable store. run-with-retry.ts interpolates `${var}` / `{{var}}` in tool
// params from it. The `variable` tool and the XML `output=` writers are gone, so nothing writes
// the scoped keys any more; the global_variables table stays.
import { getDb, asc } from '../../shared/db/client.js';
import { globalVariables } from '../../shared/db/schema.js';
import { destinationFor, seesUnplacedStores } from '../privacy.js';

/**
 * Key prefix for a tool result saved with `output="name"`: scoped to the person and server that
 * ran it, so `{{name}}` in one person's call can't read another's result (Codex crew
 * 2026-11-18: outputs were global and interpolation exposed every stored variable to everyone).
 */
export function scopedOutputPrefix(userId: string, guildId?: string | null): string {
  return `out:${userId}:${guildId || 'dm'}:`;
}

/**
 * This person's saved results from this server, under their plain names, for interpolation.
 * Channel privacy: the rows are keyed by person and server, not channel, and carry no origin,
 * so they are a whole store (engine/privacy.ts seesUnplacedStores): a result saved in a
 * private channel is not interpolated into a tool call of a public turn, or of a turn in
 * another private group. Nothing writes these rows any more; old ones remain.
 */
export async function scopedOutputsFor(
  userId: string,
  guildId: string | null | undefined,
  channelId: string | null | undefined
): Promise<Record<string, any>> {
  if (!seesUnplacedStores(destinationFor({ userId, guildId, channelId }))) {
    return {};
  }
  const all = await GlobalVariableStore.getInstance().list();
  const prefix = scopedOutputPrefix(userId, guildId);
  const mine: Record<string, any> = {};
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith(prefix)) mine[key.slice(prefix.length)] = value;
  }
  return mine;
}

export class GlobalVariableStore {
  private static instance: GlobalVariableStore;

  static getInstance(): GlobalVariableStore {
    if (!GlobalVariableStore.instance) {
      GlobalVariableStore.instance = new GlobalVariableStore();
    }
    return GlobalVariableStore.instance;
  }

  /**
   * Shutdown method for graceful cleanup (no-op for DB-backed store)
   */
  shutdown(): void {
    // DB-backed store doesn't need cleanup
  }

  /**
   * List all variables
   */
  async list(): Promise<Record<string, any>> {
    const db = getDb();
    const rows = await db
      .select({
        key: globalVariables.key,
        value: globalVariables.value,
        valueType: globalVariables.valueType,
        description: globalVariables.description,
      })
      .from(globalVariables)
      .orderBy(asc(globalVariables.key));

    const variables: Record<string, any> = {};
    for (const row of rows) {
      let value: any = row.value;
      switch (row.valueType) {
        case 'json':
          value = JSON.parse(row.value);
          break;
        case 'number':
          value = Number(row.value);
          break;
        case 'boolean':
          value = row.value === 'true';
          break;
      }
      variables[row.key] = value;
    }

    return variables;
  }
}
