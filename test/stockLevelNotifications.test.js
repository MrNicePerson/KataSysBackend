import test from 'node:test'
import assert from 'node:assert/strict'
import { createStockLevelNotifications } from '../src/domain/notifications.js'
import { collectionModels, Meta, Notification } from '../src/models/documents.js'
import { User } from '../src/models/User.js'

const products = [
  { id: 'out-new', name: 'Out new', stockQuantity: 0 },
  { id: 'out-known', name: 'Out known', stockQuantity: 0 },
  { id: 'was-out', name: 'Was out', stockQuantity: 4 },
  { id: 'restocked', name: 'Restocked', stockQuantity: 50 },
  { id: 'fine', name: 'Fine', stockQuantity: 50 },
]
const alerts = [
  { _id: 'a1', recipientId: 'admin', relatedId: 'out-known', state: 'out' },
  { _id: 'a2', recipientId: 'admin', relatedId: 'was-out', state: 'out' },
  { _id: 'a3', recipientId: 'admin', relatedId: 'restocked', state: 'low' },
]

test('a stock count reads and closes stock alerts without a query per product', async (t) => {
  const query = (rows) => ({ select: () => query(rows), lean: async () => structuredClone(rows) })
  for (const [name, model] of Object.entries(collectionModels)) {
    t.mock.method(model, 'init', async () => {})
    t.mock.method(model, 'find', () => query(name === 'products' ? products : []))
  }
  t.mock.method(Meta, 'findOne', () => query(null))
  t.mock.method(Meta, 'find', () => query([]))
  t.mock.method(User, 'find', () => query([{ _id: 'admin', role: 'admin' }, { _id: 'cashier', role: 'staff', permissions: { stock: false } }]))
  const find = t.mock.method(Notification, 'find', () => query(alerts))
  const close = t.mock.method(Notification, 'updateMany', async () => ({}))
  const write = t.mock.method(Notification, 'bulkWrite', async () => ({}))

  await createStockLevelNotifications('stock-audit', { id: 'audit-1' }, { _id: 'admin', name: 'Admin' })

  assert.equal(find.mock.callCount(), 1)
  assert.equal(close.mock.callCount(), 1)
  assert.deepEqual(close.mock.calls[0].arguments[0]._id.$in, ['a2', 'a3'])
  assert.equal(write.mock.callCount(), 1)
  const created = write.mock.calls[0].arguments[0].map(({ updateOne }) => updateOne.update.$setOnInsert)
  assert.deepEqual(created.map(({ relatedId, state, recipientId }) => [relatedId, state, recipientId]), [['out-new', 'out', 'admin'], ['was-out', 'low', 'admin']])
})
