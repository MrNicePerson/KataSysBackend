import test from 'node:test'
import assert from 'node:assert/strict'
import { collectionModels, Meta } from '../src/models/documents.js'
import { indexProducts, loadSnapshot } from "../src/store/snapshotStore.js"

// Reconciling received lines used to scan every product for every line. These tests pin the
// answers the indexed lookup has to keep giving, so the speed-up cannot quietly relink a
// line to the wrong product or invent stock that was already there.

function mockStore(t, seed = {}) {
  const tables = new Map()
  for (const [name, model] of Object.entries(collectionModels)) {
    tables.set(name, structuredClone(seed[name] || []))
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

test('a line finds the one product of its own purchase and batch', async (t) => {
  mockStore(t, {
    purchases: [{ id: 'pur-1', batchNumber: 'B1', supplierId: 's1', items: [{ lineId: 'l1', code: 'A10', productName: 'Malai', quantity: 5 }] }],
    products: [
      // Same code and name, but a different purchase: it must not be picked.
      { id: 'other', code: 'A10', name: 'Malai', purchaseId: 'pur-9', batchNumber: 'B1', stockQuantity: 5 },
      { id: 'right', code: 'A10', name: 'Malai', purchaseId: 'pur-1', batchNumber: 'B1', stockQuantity: 5 },
    ],
  })
  const snapshot = await loadSnapshot()
  assert.equal(snapshot.purchases[0].items[0].productId, 'right')
  assert.equal(snapshot.products.length, 2, 'nothing was recovered, because the line matched')
})

test('two equally good candidates leave the line alone instead of guessing', async (t) => {
  mockStore(t, {
    purchases: [{ id: 'pur-1', batchNumber: 'B1', items: [{ lineId: 'l1', code: 'A10', productName: 'Malai', quantity: 5 }] }],
    products: [
      { id: 'p1', code: 'A10', name: 'Malai', purchaseId: 'pur-1', batchNumber: 'B1', stockQuantity: 5 },
      { id: 'p2', code: 'A10', name: 'Malai', purchaseId: 'pur-1', batchNumber: 'B1', stockQuantity: 5 },
    ],
  })
  const snapshot = await loadSnapshot()
  assert.equal(snapshot.purchases[0].items[0].productId, undefined)
  assert.equal(snapshot.products.length, 2, 'an ambiguous line must not create a third product')
})

test('a batch number full of separator characters still groups correctly', async (t) => {
  // A joined string key would collide here; the lookup must not mix these two batches up.
  mockStore(t, {
    purchases: [
      { id: 'pur-1', items: [{ lineId: 'l1', code: 'A10', productName: 'Malai', batchNumber: 'B|1', quantity: 5 }] },
      { id: 'pur-1b', items: [{ lineId: 'l2', code: 'A10', productName: 'Malai', batchNumber: 'B', quantity: 5 }] },
    ],
    products: [
      { id: 'pipe', code: 'A10', name: 'Malai', purchaseId: 'pur-1', batchNumber: 'B|1', stockQuantity: 5 },
      { id: 'plain', code: 'A10', name: 'Malai', purchaseId: 'pur-1b', batchNumber: 'B', stockQuantity: 5 },
    ],
  })
  const snapshot = await loadSnapshot()
  assert.equal(snapshot.purchases[0].items[0].productId, 'pipe')
  assert.equal(snapshot.purchases[1].items[0].productId, 'plain')
})

test('a line with no product behind it still recovers one, and a later line sees it', async (t) => {
  mockStore(t, {
    purchases: [{
      id: 'pur-1', batchNumber: 'B1', supplierId: 's1', date: '2026-01-02',
      items: [
        { lineId: 'l1', code: 'A10', productName: 'Malai', quantity: 5, unitCost: 100, salePrice: 150 },
        // The same code and name again: once the first line recovers a product, this one
        // finds it and must not create a second.
        { lineId: 'l2', code: 'A10', productName: 'Malai', quantity: 3 },
      ],
    }],
    products: [],
  })
  const snapshot = await loadSnapshot()
  const recovered = snapshot.products.filter((product) => product.code === 'A10')
  assert.equal(recovered.length, 1, 'exactly one product was recovered for the two lines')
  assert.equal(snapshot.purchases[0].items[0].productId, recovered[0].id)
  assert.equal(snapshot.purchases[0].items[1].productId, recovered[0].id)
  assert.equal(recovered[0].stockQuantity, 5, 'the recovered quantity comes from the line that created it')
})

test('the index answers the same two questions a full scan did', () => {
  const products = [
    { id: 'a', purchaseId: 'p1', batchNumber: ' B1 ' },
    { id: 'b', purchaseId: 'p1', batchNumber: 'b1' },
    { id: 'c', purchaseId: 'p2', batchNumber: 'B1' },
    { id: 'd', purchaseId: undefined, batchNumber: '' },
  ]
  const lookup = indexProducts(products)
  assert.equal(lookup.byId.get('c').purchaseId, 'p2')
  assert.equal(lookup.byId.get('missing'), undefined)
  // Trimmed and lower-cased, so ' B1 ' and 'b1' land in one group, in array order.
  assert.deepEqual(lookup.inBatch('p1', 'b1').map((product) => product.id), ['a', 'b'])
  assert.deepEqual(lookup.inBatch('p2', 'b1').map((product) => product.id), ['c'])
  assert.deepEqual(lookup.inBatch('p1', 'nope'), [], 'an unknown batch is empty, never every product')
  assert.deepEqual(lookup.inBatch('nope', 'b1'), [])
  lookup.add({ id: 'e', purchaseId: 'p1', batchNumber: 'B1' })
  assert.deepEqual(lookup.inBatch('p1', 'b1').map((product) => product.id), ['a', 'b', 'e'], 'a product added later is visible')
  assert.equal(lookup.byId.get('e').id, 'e')
})
