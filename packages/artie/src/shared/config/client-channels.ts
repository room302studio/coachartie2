/**
 * Channels where Artie works for a client. CLIENT_CHANNEL_IDS, comma-separated; none by default.
 * There he is courteous and exact (engine/3-context/sources/jobs.ts), a finished result goes out
 * without waiting for the owner's Send (gateway/routes/jobs.ts), and a request that arrives while
 * he is muted by the daily budget is answered and kept (gateway/1-receive/held-requests.ts).
 */
export function isClientChannel(channelId: string | null | undefined): boolean {
  if (!channelId) return false;
  const ids = (process.env.CLIENT_CHANNEL_IDS ?? '').split(',').map((id) => id.trim());
  return ids.includes(channelId);
}

/**
 * What the client of this channel always wants, in one line: CLIENT_USUAL_<channel id>. Settings,
 * because it is one person's taste. The worker has its own copy (`usual` in its config).
 */
export function clientUsual(channelId: string | null | undefined): string | null {
  if (!channelId || !isClientChannel(channelId)) return null;
  return process.env[`CLIENT_USUAL_${channelId}`]?.trim() || null;
}
