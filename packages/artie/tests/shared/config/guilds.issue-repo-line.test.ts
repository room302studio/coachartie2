import { describe, expect, it } from 'vitest';

import { issueRepoLine, SB2_REPO, SB_REPO } from '../../../src/shared/config/guilds.js';

describe('issueRepoLine', () => {
  it('names both Subway Builder repos in a Subway Builder place, so "sb1" never needs a search', () => {
    for (const here of [SB_REPO, SB2_REPO]) {
      const line = issueRepoLine(here);
      expect(line).toContain(`GitHub issues raised here go to ${here}`);
      expect(line).toContain(`SB1 ("sb1", the released game) is ${SB_REPO}`);
      expect(line).toContain(`SB2 ("sb2") is ${SB2_REPO}`);
      expect(line).toContain('"both" means one in each');
    }
  });

  it('stays the plain line for any other repo', () => {
    expect(issueRepoLine('room302studio/coachartie2')).toBe(
      'GitHub issues raised here go to room302studio/coachartie2: use it as `repo`, never search for the repo.'
    );
  });
});
