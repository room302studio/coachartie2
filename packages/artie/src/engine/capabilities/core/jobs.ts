import { RegisteredCapability } from '../registry.js';
import { turnFiles } from '../../../shared/turn-files.js';
import { clientUsual, isClientChannel } from '../../../shared/config/client-channels.js';
import { isSmsChannelKey } from '../../../shared/sms-history.js';
import {
  MAX_BRIEF_CHARS,
  MAX_NOTE_CHARS,
  MAX_TITLE_CHARS,
  UPDATE_MINUTES,
  addJobNote,
  notesOf,
  startJob,
} from '../../../shared/db/jobs-store.js';
import { destinationFor } from '../../privacy.js';
import { jobsBlock, jobsVisibleAt, mayStartJobs } from '../../3-context/sources/jobs.js';

// =====================================================
// JOBS: work someone asked for that takes longer than a reply (shared/db/jobs-store.ts).
// Who asked and where come from the conversation, never from params: no param names a person
// or a channel. Whoever does the work reads the job and writes back through the gateway's local
// routes (gateway/routes/jobs.ts); updates post in the channel on their own.
// =====================================================

function parseId(raw: unknown): number | null {
  const m = /^j?(\d+)$/i.exec(String(raw ?? '').trim());
  if (!m) return null;
  return Number(m[1]);
}

const NOT_SAID = 'not said';

/** One short line of the brief: what they said, or that they didn't. */
function clean(raw: unknown): string {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (text === '' || text.toLowerCase() === NOT_SAID) return NOT_SAID;
  return text;
}

export const jobsCapability: RegisteredCapability = {
  name: 'jobs',
  emoji: '🛠️',
  // start and note lead to posts in this channel (discord). Both stay usable after the turn read
  // outside content, like relay add: plain words, rate-limited, to the place they came from.
  actions: {
    start: {
      effect: 'discord',
      afterOutsideContent: true,
      params: {
        title: {
          type: 'string',
          description: `A few words for what is being made (max ${MAX_TITLE_CHARS} chars)`,
          required: true,
        },
        brief: {
          type: 'string',
          description: `What they asked for, complete enough to do the work without this conversation: sources, timings, what to keep or cut. Keep their quotes and wording exactly as they typed them (max ${MAX_BRIEF_CHARS} chars)`,
          required: true,
        },
        length: {
          type: 'string',
          description: "How long it may run, only as they said it, e.g. 'under 60 seconds'. 'not said' if they didn't",
          required: true,
        },
        swears: {
          type: 'string',
          description: "What to do with swearing in the sound and in the captions, only as they said it. 'not said' if they didn't",
          required: true,
        },
        uses_earlier_upload: {
          type: 'string',
          description: "'no' when this work has nothing to do with a file they uploaded before this message",
        },
      },
    },
    note: {
      effect: 'discord',
      afterOutsideContent: true,
      params: {
        id: { type: 'string', description: 'Job id, e.g. J3', required: true, aliases: ['job_id'] },
        text: {
          type: 'string',
          description: `The change or extra detail, in full (max ${MAX_NOTE_CHARS} chars)`,
          required: true,
          aliases: ['note'],
        },
        title: { type: 'string', description: 'For a change to finished work: a few words that name the change' },
        uses_earlier_upload: {
          type: 'string',
          description: "'no' when this work has nothing to do with a file they uploaded before this message",
        },
      },
    },
    list: { effect: 'read' },
  },
  supportedActions: ['start', 'note', 'list'],
  description:
    'Work that takes longer than a reply (an edit, a batch of clips, a render): start records it, and it waits until someone takes it on; note adds a change or detail to a job in this channel, by its id (edit notes go here, not to relay, and are not counted against relay). ' +
    'Use note for a change to finished work too: it is filed as new work that follows the finished job and carries its links. Only work that is not in your context needs a new start, with its title, links and every change in the brief. ' +
    'Give that note a title that names the change. Files they attached to the message, or uploaded in the half hour before it, go with the job on their own: never say you cannot pass a file along. When this work has nothing to do with an earlier upload, pass uses_earlier_upload="no". ' +
    `Call start in the same turn you say we will take it on. It is saved, not started: say work has begun only when the job's own record says so. The finished work posts in this channel on its own, so do not promise a finish time. ` +
    'This channel\'s open and recently finished jobs are already in your context; list repeats them.',
  examples: [
    '<capability name="jobs" action="start" title="Recut of the intro" brief="Trim the first 20 seconds, keep the title card, export 16:9 and 9:16." length="under 60 seconds" swears="not said" />',
    '<capability name="jobs" action="note" id="J3" text="Also swap the music for the second track they sent." />',
  ],
  handler: async (params, _content, context) => {
    const action = String(params?.action ?? '');
    const callerId = context?.userId;
    const channelId = context?.channelId;

    if (action === 'list') {
      const seen = jobsVisibleAt(destinationFor(context));
      return jobsBlock(seen.jobs, Date.now(), seen.everywhere) ?? '📋 No open or recently finished jobs here.';
    }
    if (action !== 'start' && action !== 'note') {
      throw new Error(`Unknown jobs action: ${action}`);
    }

    if (!callerId || !channelId || isSmsChannelKey(channelId)) {
      return "❌ Not started: jobs only work in a Discord channel or DM, where the updates can be posted.";
    }
    // A job makes Artie post here for hours and puts work on the owner's desk, so it is for the
    // owner and the people linked by hand (shared/identity.ts), not every member of a server.
    if (!mayStartJobs(callerId)) {
      return "❌ Not started: I can only take on tracked work for people EJ has set up with me. Tell them that plainly; relay can pass a request to EJ.";
    }

    // Their files go with the work, from the turn and never from params (shared/turn-files.ts).
    const sources = turnFiles(context?.messageId, String(params.uses_earlier_upload ?? '') !== 'no');
    // What he says next about the work. A client never hears of queues, limits or schedules.
    let next = `Then say it is queued and that updates post here at ${UPDATE_MINUTES.join(', ')} minutes and when it is ready. Nobody has started on it yet: don't say it has started or is being worked on, and don't promise a finish time.`;
    let failed = '';
    if (isClientChannel(channelId)) {
      next = "Then say we have it and that the finished version will post here with its link. Don't say it has started, don't promise a time, and never mention a queue, a list, a limit or scheduled updates.";
      failed = ' If you cannot fix that and call again, tell them only that their request is not filed yet and that you are raising it with EJ, and pass it to him with relay. Never mention a limit or a full list.';
    }

    if (action === 'start') {
      const length = clean(params.length);
      const swears = clean(params.swears);
      const usual = clientUsual(channelId);
      let asUsual = '';
      if (usual) asUsual = `\nAs always for this client, where they did not say otherwise: ${usual}`;
      const result = startJob({
        requesterId: callerId,
        guildId: context?.guildId ?? null,
        channelId,
        title: String(params.title ?? ''),
        brief: `${String(params.brief ?? '').trim()}\nLength: ${length}\nSwearing: ${swears}${asUsual}`,
        sources,
      });
      if (!result.ok) return `❌ ${result.error}${failed}`;
      const missing = [];
      if (length === NOT_SAID && !usual) missing.push('how long it may run');
      if (swears === NOT_SAID && !usual) missing.push('whether swearing stays in the sound and the captions');
      let ask = '';
      if (missing.length > 0) ask = ` They have not said ${missing.join(' or ')}: ask that, in one line, and add the answer with note.`;
      return `◆ Filed J${result.row.id} "${result.row.title}". Now confirm it with them, as "we". Say back what we'll make, in short lines they can check at a glance: where it opens and closes, what is cut or kept, shape and length, captions and swearing, and how we read anything unclear or misspelled. Name every piece of work if they asked for more than one. If something would change the work and they didn't say it, ask that one question.${ask} Close by asking them to tell us here if any of it is wrong. ${next} Only confirm what the brief says.`;
    }

    const id = parseId(params.id);
    if (id === null) throw new Error('id is required, e.g. J3');
    const title = String(params.title ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
    const result = addJobNote({ id, channelId, by: callerId, text: String(params.text ?? ''), sources, title });
    if (!result.ok) return `❌ ${result.error}${failed}`;
    const confirm = 'Confirm it, as "we": say back exactly what will change and what stays as it was, so they can correct us.';
    // No notes: the work had closed, so the change was started as a job of its own (addJobNote).
    if (notesOf(result.row).length === 0) {
      return `◆ Filed as J${result.row.id}, a change to J${result.row.follows} "${result.row.title}", which was already delivered. ${confirm} ${next}`;
    }
    return `✅ Note added to J${result.row.id} "${result.row.title}". ${confirm} The version with this change will post here when it is made.`;
  },
};
