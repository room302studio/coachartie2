import { describe, expect, it } from 'vitest';

import { GUILD_CONFIGS, issueRepoLine, SB_REPO } from '../../../src/shared/config/guilds.js';

describe('issueRepoLine', () => {
  it('is the same plain line for any repo, and names no other', () => {
    for (const repo of [SB_REPO, 'room302studio/coachartie2']) {
      expect(issueRepoLine(repo)).toBe(
        `GitHub issues raised here go to ${repo}: use it as \`repo\`, never search for the repo.`
      );
    }
  });
});

describe('knownRepos', () => {
  it('is empty in the public server: everyone there would hear the names', () => {
    expect(GUILD_CONFIGS.subwaybuilder.knownRepos).toBeUndefined();
  });
});
