import test from 'node:test'
import assert from 'node:assert/strict'
import { collectionModels, Meta } from '../src/models/documents.js'
import { runCommand } from '../src/store/snapshotStore.js'

test('sync replay creates one account, rejects changed payload and isolates users', async (t) => {
  const tables = new Map()
  for (const [name, model] of Object.entries(collectionModels)) {
    tables.set(name, [])
    t.mock.method(model, 'init', async () => {})
    t.mock.method(model, 'find', () => ({ lean: async () => structuredClone(tables.get(name)) }))
    t.mock.method(model, 'deleteMany', async () => tables.set(name, []))
    t.mock.method(model, 'insertMany', async (rows) => tables.set(name, structuredClone(rows)))
  }
  const metadata = new Map()
  t.mock.method(Meta, 'findOne', ({ id }) => ({ lean: async () => structuredClone(metadata.get(id)) }))
  t.mock.method(Meta, 'find', ({ id }) => ({ lean: async () => structuredClone([...metadata.values()].filter((row) => id.$in.includes(row.id))) }))
  t.mock.method(Meta, 'create', async (row) => { metadata.set(row.id, structuredClone(row)) })
  t.mock.method(Meta, 'deleteOne', async ({ id }) => { metadata.delete(id) })
  t.mock.method(Meta, 'replaceOne', async ({ id }, row) => { metadata.set(id, structuredClone(row)) })
  const key = '12345678-1234-1234-1234-123456789abc'
  const payload = { name: 'Sync customer', openingBalance: 0 }
  const first = await runCommand('create-customer', payload, { id: 'user-a' }, key, 0)
  assert.deepEqual(await runCommand('create-customer', payload, { id: 'user-a' }, key, 0), first)
  assert.equal(tables.get('customers').length, 1)
  await assert.rejects(runCommand('create-customer', { ...payload, name: 'Changed' }, { id: 'user-a' }, key), /different operation/)
  assert.equal(tables.get('customers').length, 1)
  // Adding a customer overwrites nothing, so a revision left behind by another user's
  // write no longer blocks it; see syncConflictScope.test.js for what still does.
  await runCommand('create-customer', { name: 'Other customer' }, { id: 'user-b' }, key, 0)
  assert.equal(tables.get('customers').length, 2)
  assert.equal(collectionModels.products.deleteMany.mock.callCount(), 0, 'unrelated stock collection is not rewritten')
})
