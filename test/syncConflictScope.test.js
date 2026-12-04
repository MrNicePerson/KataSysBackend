import test from 'node:test'
import assert from 'node:assert/strict'
import { collectionModels, Meta } from '../src/models/documents.js'
import { requiresUnchangedData, runCommand } from '../src/store/snapshotStore.js'
// A sale needs the opening for the day it is dated, so these fixtures follow the shop's
// own clock instead of a date written into the test.
import { businessDateString } from '../src/domain/businessLogic.js'

const today = businessDateString()

// The snapshot is mocked in memory so nothing reaches a real database.
function useMemoryStore(t) {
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
  return tables
}

const keyFor = (suffix) => `12345678-1234-1234-1234-1234567890${suffix}`

test('a sale saves even though another user wrote in the meantime', async (t) => {
  const tables = useMemoryStore(t)

  // Another terminal records a customer first, so the shared revision moves to 1.
  await runCommand('create-customer', { name: 'Walk-in', openingBalance: 0 }, { id: 'user-a' }, keyFor('01'), 0)
  const product = await runCommand('create-product', {
    name: 'Malai Print Vol 1', article: 'MP-1', salePrice: 3900, stockQuantity: 46, averageCost: 3000,
  }, { id: 'user-a' }, keyFor('02'), 1)

  await runCommand('daily-record', { type: 'opening', date: today, amount: 1000 }, { id: 'user-a' }, keyFor('04'), 2)

  // The till still holds the revision from when the bill screen was opened.
  const sale = await runCommand('create-sale', {
    date: today,
    items: [{ productId: product.id, quantity: 24, price: 3900 }],
    payments: { cash: 93600 },
    idempotencyKey: keyFor('03'),
  }, { id: 'user-b' }, keyFor('03'), 0)

  assert.equal(sale.items[0].quantity, 24)
  assert.equal(tables.get('sales').length, 1)
})

test('a stale sale is still refused when the stock has since been sold', async (t) => {
  useMemoryStore(t)
  const product = await runCommand('create-product', {
    name: 'Nureh Premier', article: 'NP-1', salePrice: 5100, stockQuantity: 5, averageCost: 4000,
  }, { id: 'user-a' }, keyFor('11'), 0)
  await runCommand('daily-record', { type: 'opening', date: today, amount: 1000 }, { id: 'user-a' }, keyFor('13'), 1)

  await assert.rejects(runCommand('create-sale', {
    date: today,
    items: [{ productId: product.id, quantity: 6, price: 5100 }],
    payments: { cash: 30600 },
    idempotencyKey: keyFor('12'),
  }, { id: 'user-b' }, keyFor('12'), 0), /Not enough available stock/)
})

test('editing an existing record still needs the data to be unchanged', async (t) => {
  useMemoryStore(t)
  const customer = await runCommand('create-customer', { name: 'Shazadi', openingBalance: 0 }, { id: 'user-a' }, keyFor('21'), 0)

  // Revision is 1 now; an edit sent from a form loaded at revision 0 must not land.
  const rejection = await runCommand('update-account', { accountId: customer.id, accountType: 'customer', name: 'Changed' }, { id: 'user-b' }, keyFor('22'), 0)
    .then(() => null, (error) => error)
  assert.match(rejection.message, /Data changed since this form was loaded/)
  assert.equal(rejection.syncRejected, true)
  assert.equal(rejection.syncRevision, 1, 'the current revision comes back so the client can refresh and retry')
})

test('only append-only commands skip the revision check', () => {
  for (const command of ['create-sale', 'account-payment', 'expense', 'daily-record', 'hold-order']) {
    assert.equal(requiresUnchangedData(command), false, command)
  }
  for (const command of ['update-sale-bill', 'cheque-status', 'adjust-stock', 'delete-cheque', 'save-settings', 'restore-backup']) {
    assert.equal(requiresUnchangedData(command), true, command)
  }
  assert.equal(requiresUnchangedData('a-command-added-later'), true, 'an unknown command must default to the strict check')
})
