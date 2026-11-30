/**
 * Discord user mentions in raw message text (wave 10, ledger Top-5 #5).
 *
 * `<@id>` and the legacy nickname form `<@!id>` both mean "user id". Where a live Message is
 * at hand discord.js's `cleanContent` resolves mentions too, but it also rewrites the bot's own
 * mention to "@Coach Artie", channels to #name and roles to @role; the sites that use this
 * helper strip or rename specific users only, and the engine's prompt depends on that.
 *
 * The blocklist and privacy opt-out keep their own regexes (ledger KEEP): they match names
 * and ids in arbitrary stored text, not just mention tokens.
 */

/**
 * True when `text` @-mentions `userId` itself (`<@id>` / `<@!id>`). Role mentions (`<@&id>`),
 * @everyone and reply pings don't count, and they don't cancel a real mention next to them:
 * "<@&mods> <@artie> help" addresses Artie (until 2026-11-24 any role mention vetoed it).
 */
export function mentionsUser(text: string, userId: string | undefined | null): boolean {
  if (!userId || !/^\d+$/.test(userId)) return false;
  return new RegExp(`<@!?${userId}>`).test(text);
}

/** Replace every `<@id>` / `<@!id>` mention of `userId` with `replacement`. Non-ids are left alone. */
export function replaceMention(text: string, userId: string | undefined | null, replacement: string): string {
  if (!userId || !/^\d+$/.test(userId)) return text;
  return text.replace(new RegExp(`<@!?${userId}>`, 'g'), () => replacement);
}

/** The bits of a discord.js Message that `mentionsArtie` / `stripArtieMention` read. */
export interface ArtieMentionable {
  content: string;
  guild?: { members: { me?: { roles: { botRole?: { id: string } | null } } | null } } | null;
  mentions?: { roles?: { has(id: string): boolean } } | null;
}

/**
 * The id of the bot's own managed integration role in this message's guild (discord.js
 * `members.me.roles.botRole`), or undefined in DMs / when the bot has none. Derived, never
 * hardcoded: every guild has a different id. Discord's "@coachartie" autocomplete offers this
 * role next to the bot user, so people pick it and ping the role instead of the user.
 */
export function botRoleIdOf(message: ArtieMentionable): string | undefined {
  return message.guild?.members.me?.roles.botRole?.id ?? undefined;
}

/**
 * True when the message pings Artie: his user (`<@id>`) or his own managed role (`<@&roleId>`).
 * Role presence is read from the payload's `mentions.roles` too, which survives even if the
 * text is empty. @everyone/@here and any other role don't count.
 */
export function mentionsArtie(message: ArtieMentionable, botId: string | undefined | null): boolean {
  if (mentionsUser(message.content, botId)) return true;
  const roleId = botRoleIdOf(message);
  if (!roleId) return false;
  return message.content.includes(`<@&${roleId}>`) || message.mentions?.roles?.has(roleId) === true;
}

/** Remove Artie's user mention and his managed-role mention from the text. */
export function stripArtieMention(message: ArtieMentionable, botId: string | undefined | null): string {
  let text = replaceMention(message.content, botId, '');
  const roleId = botRoleIdOf(message);
  if (roleId && /^\d+$/.test(roleId)) {
    text = text.split(`<@&${roleId}>`).join('');
  }
  return text;
}
