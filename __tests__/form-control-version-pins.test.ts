/**
 * Form control version pins.
 *  - A form names the control version it was designed with. When that exact
 *    version isn't in the workspace's library, the frame serves the newest
 *    installed version with the same major that isn't older
 *    (lib/services/form-controls pickCompatibleVersion).
 *  - Gallery packages pin exactly the control versions they ship: a package
 *    built after a control update must not keep the old pin (the CSAT survey
 *    showed "Version 1.1.0 of ut-slider is not in this workspace's library").
 */
import { describe, expect, it } from 'vitest'
import { pickCompatibleVersion } from '@/lib/services/form-controls'

describe('pickCompatibleVersion', () => {
  it('picks the newest same-major version that is not older than the pin', () => {
    expect(pickCompatibleVersion('1.1.0', ['1.0.0', '1.2.0', '1.10.1', '2.0.0'])).toBe('1.10.1')
    expect(pickCompatibleVersion('1.1.0', ['1.1.0'])).toBe('1.1.0')
  })
  it('never an older version, another major, or something that is not semver', () => {
    expect(pickCompatibleVersion('1.3.0', ['1.2.0', '2.0.0'])).toBeNull()
    expect(pickCompatibleVersion('1.0.0', ['2.0.0', 'latest'])).toBeNull()
    expect(pickCompatibleVersion('1.0.0', [])).toBeNull()
  })
})
