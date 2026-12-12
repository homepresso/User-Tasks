'use client'

/* eslint-disable @typescript-eslint/no-explicit-any -- role rows come untyped from governance.settingsPage */

import { useState } from 'react'
import { useSubmitGuard } from '@/hooks/use-submit-guard'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field } from '@/components/ui/field'
import { Dialog, DialogBody, DialogContent, DialogFooter } from '@/components/ui/dialog'
import { InlineNotice } from '@/components/ui/inline-notice'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { RolePermissionsGrid } from './role-permissions-grid'
import {
  BUILDER_CAPABILITIES, builderCapabilitiesOf, personalBuilderPermissions, scopeConflicts, withBuilderCapability,
  type AssetScope, type BuilderCapability,
} from '@/lib/asset-scope'

export interface RoleEditorData {
  name: string
  description: string
  permissions: string[]
  asset_scope: AssetScope
  can_share: boolean
}

interface Props {
  role?: any
  /** A new role from a template: 'personal_builder' starts as a Personal builder that builds workflows and forms. */
  template?: 'personal_builder'
  onSave: (data: RoleEditorData, roleId?: string) => Promise<void>
  onClose: () => void
}

/**
 * Role editor. Besides the permission grid, a custom role has an asset scope
 * (lib/asset-scope.ts): "All assets", or "Personal builder" — people with
 * the role see and build only what they created and what is shared with
 * them. A Personal builder picks what they may build (the capability picker
 * adds or removes those permissions) and whether they may share it.
 */
export function RoleEditor({ role, template, onSave, onClose }: Props) {
  const fromTemplate = !role && template === 'personal_builder'
  const [name, setName] = useState(role?.name ?? (fromTemplate ? 'Personal builder' : ''))
  const [description, setDescription] = useState(role?.description ?? (fromTemplate ? 'Builds their own workflows and forms; sees only what they build and what is shared with them' : ''))
  const [permissions, setPermissions] = useState<Set<string>>(new Set(role?.permissions ?? (fromTemplate ? personalBuilderPermissions(['workflows', 'forms']) : [])))
  const [scope, setScope] = useState<AssetScope>(role?.asset_scope === 'own_and_shared' || fromTemplate ? 'own_and_shared' : 'all')
  const [canShare, setCanShare] = useState<boolean>(role ? role.can_share === true : fromTemplate)
  const [showAll, setShowAll] = useState(!fromTemplate && role?.asset_scope !== 'own_and_shared')
  const [saving, setSaving] = useState(false)
  // Synchronous guard: two clicks in one frame both see saving === false.
  const saveGuard = useSubmitGuard()
  const [error, setError] = useState('')

  const personal = scope === 'own_and_shared'
  const conflicts = personal ? scopeConflicts(permissions) : []
  const capabilities = new Set<BuilderCapability>(builderCapabilitiesOf(permissions))

  async function handleSave() {
    await saveGuard.run(async () => {
      if (!name.trim()) return
      setSaving(true)
      setError('')
      try {
        await onSave({ name: name.trim(), description: description.trim(), permissions: [...permissions], asset_scope: scope, can_share: personal && canShare }, role?.id)
      } catch (err: any) {
        setError(err.message)
      }
      setSaving(false)
    })
  }

  // System role permissions are fixed (pen test F-5): shown, not editable.
  const locked = Boolean(role?.is_system)

  function togglePermission(key: string) {
    if (locked) return
    setPermissions(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function toggleGroup(keys: string[]) {
    if (locked) return
    setPermissions(prev => {
      const next = new Set(prev)
      const allSelected = keys.every(k => next.has(k))
      keys.forEach(k => { if (allSelected) next.delete(k); else next.add(k) })
      return next
    })
  }

  function changeScope(next: AssetScope) {
    if (locked) return
    setScope(next)
    // A new Personal builder starts from the template's base permissions.
    if (next === 'own_and_shared' && !role && permissions.size === 0) setPermissions(new Set(personalBuilderPermissions(['workflows', 'forms'])))
  }

  function toggleCapability(cap: BuilderCapability, on: boolean) {
    setPermissions(prev => new Set(withBuilderCapability([...prev], cap, on)))
  }

  function removeConflicts() {
    setPermissions(prev => new Set([...prev].filter((p) => !conflicts.includes(p as any))))
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent size="wide" title={role ? `Edit ${role.name}` : fromTemplate ? 'New personal builder role' : 'New role'} description="A role is a named set of permissions you assign to people.">
        <DialogBody className="space-y-5">
          {error && <InlineNotice tone="danger" message={error} />}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" description={role?.is_system ? 'System role names and permissions can’t be changed; the description can. Create a custom role for a different set.' : undefined}>
              <Input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Approver" disabled={role?.is_system} />
            </Field>
            <Field label="Description" optional>
              <Input value={description} onChange={e => setDescription(e.target.value)} placeholder="What this role is for" />
            </Field>
          </div>

          {!locked && (
            <section className="space-y-3 rounded-lg border border-border p-4" data-role-asset-scope>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-ui font-medium text-fg">What can people with this role see?</p>
                  <p className="text-xs text-fg-muted">
                    {personal
                      ? 'Personal builder: only the workflows, forms, agents, data tables, reports and connectors they create, and the ones shared with them (directly or through a team). Owners and admins always see everything.'
                      : 'Every asset their permissions allow, across the workspace.'}
                  </p>
                </div>
                <SegmentedControl<AssetScope>
                  aria-label="Asset scope"
                  value={scope}
                  onValueChange={changeScope}
                  options={[{ value: 'all', text: 'All assets' }, { value: 'own_and_shared', text: 'Personal builder' }]}
                />
              </div>

              {personal && (
                <>
                  <div>
                    <p className="mb-2 text-xs font-medium text-fg-muted">They can build</p>
                    <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="They can build">
                      {BUILDER_CAPABILITIES.map((cap) => (
                        <Checkbox
                          key={cap.key}
                          checked={capabilities.has(cap.key)}
                          onChange={(e) => toggleCapability(cap.key, e.target.checked)}
                          label={cap.label}
                          description={cap.description}
                        />
                      ))}
                    </div>
                  </div>
                  <Switch
                    checked={canShare}
                    onCheckedChange={setCanShare}
                    label="They can share what they build with people and teams (View, Edit, Run)"
                  />
                  {conflicts.length > 0 && (
                    <InlineNotice
                      tone="warning"
                      message={`A Personal builder can't hold ${conflicts.join(', ')}: each reaches every asset of the workspace.`}
                      actions={<Button size="sm" variant="secondary" onClick={removeConflicts}>Remove them</Button>}
                    />
                  )}
                </>
              )}
            </section>
          )}

          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-ui font-medium text-fg">
                Permissions <span className="num font-normal text-fg-muted">{permissions.size} selected</span>
              </p>
              <div className="flex items-center gap-2">
                {personal && !locked && (
                  <Button type="button" variant="link" size="sm" onClick={() => setShowAll((v) => !v)}>{showAll ? 'Hide all permissions' : 'Show all permissions'}</Button>
                )}
                {!locked && (!personal || showAll) && <Button type="button" variant="link" size="sm" onClick={() => setPermissions(new Set())} disabled={permissions.size === 0}>Clear all</Button>}
              </div>
            </div>
            {(!personal || showAll || locked) && (
              <RolePermissionsGrid
                selected={permissions}
                onToggle={togglePermission}
                onToggleGroup={toggleGroup}
              />
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={handleSave} disabled={!name.trim() || conflicts.length > 0} loading={saving}>
            {role ? 'Save role' : 'Create role'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
