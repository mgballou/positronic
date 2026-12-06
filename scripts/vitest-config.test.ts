import { expect, it } from 'vitest'

import config, { localArtifactExcludes } from '../vitest.config.js'

it('excludes nested Codex clones and temporary scratch folders from test discovery', () => {
  expect(config.test?.exclude).toEqual(expect.arrayContaining(localArtifactExcludes))
  expect(localArtifactExcludes).toEqual(['**/.codex-*/**', '**/.tmp-*/**'])
})
