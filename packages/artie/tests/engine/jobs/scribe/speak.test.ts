import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ generate: vi.fn(), speech: vi.fn(), append: vi.fn() }));
vi.mock('../../../../src/engine/4-generate/openrouter.js', () => ({
  openRouterService: { generateFromMessageChain: m.generate },
}));
vi.mock('../../../../src/engine/capabilities/speech.js', () => ({ synthesizeSpeech: m.speech }));
vi.mock('../../../../src/engine/3-context/prompt-store.js', () => ({
  promptStore: { getPrompt: async () => null },
}));
vi.mock('../../../../src/engine/memory/recall.js', () => ({
  MemoryRecaller: class {
    getMemoryContext = async () => ({ content: '' });
  },
}));
vi.mock('../../../../src/shared/db/scribe-store.js', () => ({
  getScribeSession: () => ({ sessionId: 's', guildId: 'g', voiceChannelId: 'v', status: 'active' }),
  listScribeUtterances: () => [{ displayName: 'Colin', text: 'Artie, you there?' }],
  appendScribeUtterance: m.append,
}));

import {
  answerInCall,
  finishedSpeaking,
  forgetCall,
  mightBeForArtie,
  spokenWords,
} from '../../../../src/engine/jobs/scribe/speak.js';

const ask = { sessionId: 's', userId: 'colin', text: 'Artie, you there?' };

beforeEach(() => {
  vi.clearAllMocks();
  forgetCall('s');
  m.speech.mockResolvedValue(Buffer.from('mp3'));
});

describe('talking in a call', () => {
  it('an ordinary line costs nothing', async () => {
    // Real lines from the 2026-12-10 call.
    for (const text of ['Already, right after the meeting.', 'The party starts at three.', 'That works.']) {
      expect(await answerInCall({ ...ask, text })).toBeNull();
    }
    expect(m.generate).not.toHaveBeenCalled();
  });

  it('knows his name the way Whisper writes it', () => {
    for (const text of ['Hey Artie, speak up.', 'Arty?', "What if you make them too hardy's", 'license RD one time']) {
      expect(mightBeForArtie('s', 'x', text), text).toBe(true);
    }
  });

  it('talked about, not to: stays quiet', async () => {
    m.generate.mockResolvedValue('[QUIET]');
    expect(await answerInCall({ ...ask, text: 'I asked Artie and he said no' })).toBeNull();
    expect(m.speech).not.toHaveBeenCalled();
    expect(spokenWords('[quiet].')).toBeNull();
  });

  it('spoken to: answers once at a time, notes it, then the same person may follow up', async () => {
    m.generate.mockResolvedValue("**Yeah**, I'm here.");
    const answer = await answerInCall(ask);
    expect(answer?.text).toBe("Yeah, I'm here.");
    expect(await answerInCall(ask)).toBeNull(); // still talking
    finishedSpeaking({ sessionId: 's', userId: 'colin', text: answer!.text, heard: 'all' });
    expect(m.append).toHaveBeenCalledWith(expect.objectContaining({ displayName: 'Artie' }));
    expect(mightBeForArtie('s', 'colin', 'cool, how are you?')).toBe(true);
    expect(mightBeForArtie('s', 'alex', 'cool, how are you?')).toBe(false);
  });

  it('a failed voice frees him to answer the next one', async () => {
    m.generate.mockResolvedValue('hi');
    m.speech.mockRejectedValueOnce(new Error('402'));
    await expect(answerInCall(ask)).rejects.toThrow('402');
    expect((await answerInCall(ask))?.text).toBe('hi');
  });
});
