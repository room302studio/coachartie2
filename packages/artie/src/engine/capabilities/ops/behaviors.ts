import type { RegisteredCapability, CapabilityContext } from '../registry.js';
import * as gateway from '../../../gateway/api.js';
import { isOwner } from '../../../shared/config/owner.js';
import { mintTrustedGuild, type TrustedGuildId } from '../../../shared/trusted-ids.js';
import { BEHAVIOR_NAMES, BEHAVIOR_PARAM_KEYS, isBehaviorName } from '../../../shared/behavior-names.js';
import {
  BehaviorStoreError,
  GUILD_SCOPE_ID,
  behaviorHistory,
  isBehaviorLive,
  listBehaviorRows,
  setBehavior,
  statsFor,
  type BehaviorRow,
  type ScopeType,
} from '../../../shared/db/behavior-store.js';
import { optionalString } from '../args.js';

/**
 * Guild behaviors admin (EJ only): which un-pinged behaviors are on, in which server and forum.
 *
 * Two switches must both be on for a behavior to act: the server's `master` row and the
 * behavior's own row. `set` writes a row (and a history row); new rows start in dry-run, which
 * logs what the behavior WOULD do and posts nothing, until `dryRun` is set to false explicitly.
 * Servers and forums are named by name or id and must be ones Artie is actually in. The `set`
 * action is `discord` effect: owner-only, and refused on a turn tainted by outside text.
 */

interface NamedThing {
  id: string;
  name: string;
}

type Resolved<T> = { ok: true; value: T } | { ok: false; error: string };

/** Exact id, then exact name (case-insensitive, leading # ignored), then a unique substring. */
function resolveByName<T extends NamedThing>(wanted: string, things: T[], noun: string): Resolved<T> {
  const needle = wanted.trim().replace(/^#/, '').toLowerCase();
  if (needle.length === 0) {
    return { ok: false, error: `${noun} name is empty` };
  }
  const byId = things.find((t) => t.id === wanted.trim());
  if (byId) return { ok: true, value: byId };
  const exact = things.filter((t) => t.name.toLowerCase() === needle);
  if (exact.length === 1) return { ok: true, value: exact[0] };
  let pool = exact;
  if (exact.length <= 1) {
    pool = things.filter((t) => t.name.toLowerCase().includes(needle));
  }
  if (pool.length === 1) return { ok: true, value: pool[0] };
  if (pool.length === 0) {
    return { ok: false, error: `no ${noun} matching "${wanted}"` };
  }
  const names = pool.slice(0, 8).map((t) => `${t.name} (${t.id})`);
  return { ok: false, error: `"${wanted}" matches several ${noun}s: ${names.join(', ')}. Use the id.` };
}

function parseBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (['true', 'on', 'yes', '1', 'enable', 'enabled'].includes(text)) return true;
  if (['false', 'off', 'no', '0', 'disable', 'disabled'].includes(text)) return false;
  return undefined;
}

function parseSettings(raw: unknown): Resolved<Record<string, unknown> | undefined> {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: undefined };
  }
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'settings must be a JSON object, e.g. {"minScore":0.6,"dryRun":true}' };
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'settings must be a JSON object' };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

/** The server this call is about: the one named, else the conversation's. */
function resolveGuild(
  params: Record<string, unknown>,
  context: CapabilityContext | undefined
): Resolved<{ id: TrustedGuildId; name: string } | null> {
  const named = optionalString(params.guild);
  const guilds = gateway.listBotGuilds();
  if (named && named.toLowerCase() !== 'all') {
    const hit = resolveByName(named, guilds, 'server');
    if (!hit.ok) {
      if (guilds.length === 0) {
        return { ok: false, error: 'the Discord gateway is not connected, so I cannot look up servers' };
      }
      return hit;
    }
    // Only EJ reaches here (the registry gate), naming a server Artie is in.
    const id = mintTrustedGuild(hit.value.id, 'owner-dm-choice');
    if (!id) return { ok: false, error: 'bad server id' };
    return { ok: true, value: { id, name: hit.value.name } };
  }
  if (named === undefined && context?.guildId) {
    const known = guilds.find((g) => g.id === context.guildId);
    return { ok: true, value: { id: context.guildId, name: known?.name ?? context.guildId } };
  }
  return { ok: true, value: null };
}

function guildLabel(guildId: string): string {
  const known = gateway.listBotGuilds().find((g) => g.id === guildId);
  if (known) return `${known.name} (${guildId})`;
  return guildId;
}

function scopeLabel(row: { guildId: string; scopeId: string }): string {
  if (row.scopeId === GUILD_SCOPE_ID) return 'whole server';
  const known = gateway.listGuildScopes(row.guildId).find((s) => s.id === row.scopeId);
  if (known) return `#${known.name} (${row.scopeId})`;
  return row.scopeId;
}

function describeRow(row: BehaviorRow): string {
  let state = 'off';
  if (row.enabled) state = 'ON';
  let dry = '';
  if (row.params.dryRun === true) dry = ' dry-run';
  const settings = JSON.stringify(row.params);
  let live = '';
  if (row.enabled && row.behavior !== 'master') {
    const guildId = row.guildId as TrustedGuildId;
    if (!isBehaviorLive(guildId, row.behavior, row.scopeId)) {
      live = ' [not live: master is off here]';
    }
  }
  return `${row.behavior} | ${scopeLabel(row)} | ${state}${dry}${live} | ${settings} | by ${row.setBy}, ${row.updatedAt}`;
}

function doList(guild: { id: TrustedGuildId } | null): string {
  const rows = listBehaviorRows(guild?.id);
  if (rows.length === 0) {
    return 'No behavior rows. Everything is off.';
  }
  const lines: string[] = [];
  let current = '';
  for (const row of rows) {
    if (row.guildId !== current) {
      current = row.guildId;
      lines.push(`Server ${guildLabel(current)}`);
    }
    lines.push(`  ${describeRow(row)}`);
  }
  return lines.join('\n');
}

function doHistory(guild: { id: TrustedGuildId } | null, params: Record<string, unknown>): string {
  const limit = Number(params.limit) || 20;
  let behavior;
  const wanted = optionalString(params.behavior);
  if (wanted) {
    if (!isBehaviorName(wanted)) {
      return `Unknown behavior "${wanted}". Known: ${BEHAVIOR_NAMES.join(', ')}.`;
    }
    behavior = wanted;
  }
  const rows = behaviorHistory({ guildId: guild?.id, behavior, limit });
  if (rows.length === 0) {
    return 'No changes recorded.';
  }
  return rows
    .map((r) => {
      let on = 'off';
      if (r.enabled) on = 'ON';
      let why = '';
      if (r.reason) why = ` | ${r.reason}`;
      return `${r.at} | ${guildLabel(r.guildId)} | ${r.behavior} | ${scopeLabel(r)} | ${on} | ${JSON.stringify(r.params)} | by ${r.changedBy}${why}`;
    })
    .join('\n');
}

function doStats(guild: { id: TrustedGuildId } | null, params: Record<string, unknown>): string {
  const days = Number(params.days) || 30;
  const stats = statsFor(guild?.id, days);
  if (stats.length === 0) {
    return `No behavior activity in the last ${days} days.`;
  }
  const lines = stats.map((s) => {
    const rate = `${Math.round(s.negativeRate * 100)}%`;
    return `${guildLabel(s.guildId)} | ${s.behavior} | ${scopeLabel(s)} | live ${s.posts}, dry-run ${s.dryRuns}, negative ${s.negativePosts} (${rate}), dismissed ${s.dismissals}, deleted ${s.deletions}, converted ${s.conversions}, replies ${s.replies}`;
  });
  lines.push(
    'Note: reactions and tags cannot be dismissed, so their negative rate undercounts. Conversions and removals are the only data on those.'
  );
  return lines.join('\n');
}

function doSet(
  params: Record<string, unknown>,
  context: CapabilityContext | undefined,
  guild: { id: TrustedGuildId; name: string } | null
): string {
  // The registry already refuses non-owners and tainted turns; this is the belt to its braces.
  if (!isOwner(String(context?.userId ?? ''))) {
    return "That one's EJ-only.";
  }
  if (!guild) {
    return 'Which server? Say guild="<server name>" (a server Artie is in).';
  }
  const behaviorName = optionalString(params.behavior);
  if (!behaviorName || !isBehaviorName(behaviorName)) {
    return `Which behavior? Known: ${BEHAVIOR_NAMES.join(', ')}.`;
  }
  const enabled = parseBool(params.enabled);
  if (enabled === undefined) {
    return 'Say enabled=true or enabled=false.';
  }
  const settings = parseSettings(params.settings);
  if (!settings.ok) {
    return `Not changed: ${settings.error}. Known keys: ${BEHAVIOR_PARAM_KEYS.join(', ')}.`;
  }

  let scopeType: ScopeType = 'guild';
  let scopeId = GUILD_SCOPE_ID;
  let scopeName = 'the whole server';
  const wantedScope = optionalString(params.scope);
  const wholeServer = wantedScope === undefined || ['*', 'all', 'guild', 'server'].includes(wantedScope.toLowerCase());
  if (!wholeServer && wantedScope) {
    const hit = resolveByName(wantedScope, gateway.listGuildScopes(guild.id), 'forum or channel');
    if (!hit.ok) {
      return `Not changed: ${hit.error} in ${guild.name}.`;
    }
    scopeType = hit.value.kind;
    scopeId = hit.value.id;
    scopeName = `#${hit.value.name}`;
  } else if (behaviorName !== 'master' && wantedScope === undefined) {
    return 'Which forum or channel? Name it, or say scope="*" for the whole server.';
  }

  try {
    const row = setBehavior({
      guildId: guild.id,
      behavior: behaviorName,
      scopeType,
      scopeId,
      enabled,
      params: settings.value,
      setBy: `owner:${context?.userId}`,
      note: optionalString(params.note) ?? null,
      reason: optionalString(params.reason) ?? null,
    });
    let warn = '';
    if (behaviorName !== 'master' && enabled && !isBehaviorLive(guild.id, behaviorName, scopeId)) {
      warn = '\nNot live yet: the server master switch is off. Set behavior=master enabled=true to arm it.';
    }
    if (row.params.dryRun === true && enabled) {
      warn += '\nDry-run: it will log what it would do and post nothing. Set settings {"dryRun":false} to go live.';
    }
    return `Saved on ${guild.name}, ${scopeName}:\n${describeRow(row)}${warn}`;
  } catch (error) {
    if (error instanceof BehaviorStoreError) {
      return `Not changed: ${error.message}.`;
    }
    throw error;
  }
}

export const behaviorsCapability: RegisteredCapability = {
  name: 'behaviors',
  emoji: '🎛️',
  supportedActions: ['list', 'set', 'history', 'stats'],
  actions: {
    list: { effect: 'read', who: 'owner' },
    // `discord` keeps the taint gate on: text read mid-turn must not flip a public switch.
    // No approval queue: EJ is the one asking, and the row starts in dry-run.
    set: {
      effect: 'discord',
      who: 'owner',
      params: {
        behavior: { type: 'string', description: 'master or a behavior name', enum: BEHAVIOR_NAMES },
        enabled: { type: 'boolean', description: 'switch the row on or off' },
        guild: { type: 'string', description: 'server name or id (default: this conversation)' },
        scope: { type: 'string', description: 'forum or channel name or id, or * for the whole server' },
        settings: { type: 'string', description: `JSON object, keys: ${BEHAVIOR_PARAM_KEYS.join(', ')}` },
        note: { type: 'string', description: 'free-text note stored on the row' },
      },
    },
    history: { effect: 'read', who: 'owner' },
    stats: { effect: 'read', who: 'owner' },
  },
  description:
    "EJ-only. Guild behaviors: un-pinged things Artie may do in forums and channels. Two switches must both be on: the server's master row and the behavior's row. " +
    'list shows rows; set writes one (new rows start in dry-run); history shows changes; stats shows how each behavior is doing.',
  requiredParams: [],
  handler: async (params, _content, context) => {
    const action = String(params.action ?? 'list');
    const guild = resolveGuild(params, context);
    if (!guild.ok) {
      return guild.error;
    }
    switch (action) {
      case 'list':
        return doList(guild.value);
      case 'history':
        return doHistory(guild.value, params);
      case 'stats':
        return doStats(guild.value, params);
      case 'set':
        return doSet(params, context, guild.value);
      default:
        throw new Error(`Unknown action: ${action}. Supported actions: list, set, history, stats`);
    }
  },
  examples: [
    '<capability name="behaviors" action="list" />',
    '<capability name="behaviors" action="set" guild="SB2" behavior="master" enabled="true" />',
    '<capability name="behaviors" action="set" guild="SB2" scope="bug-reports" behavior="thread.version_dupe_check" enabled="true" settings=\'{"minScore":0.6}\' />',
    '<capability name="behaviors" action="stats" />',
  ],
};
