/** Caption tokens over lists: {{value.hosts.length}} and {{value.hosts|count}} (documented, tested). */
import { describe, expect, it } from 'vitest'
import { captionInputs, captionPaths, renderCaption } from '@/lib/apps/metric-caption'

describe('list length caption tokens', () => {
  const record = { total: 4, hosts: ['a', 'b', 'c'], empty: [] }
  it('.length and |count give the number of items', () => {
    for (const caption of ['across {{value.hosts.length}} hosts', 'across {{value.hosts|count}} hosts']) {
      const c = { caption }
      expect(captionPaths(c).values).toEqual(['hosts.length'])
      expect(renderCaption(c, captionInputs(c, record, null), 4)?.text).toBe('across 3 hosts')
    }
  })
  it('an empty or missing list is 0 with |count', () => {
    const c = { caption: '{{value.empty|count}} / {{value.none|count}}' }
    expect(renderCaption(c, captionInputs(c, record, null), 0)?.text).toBe('0 / 0')
  })
})
