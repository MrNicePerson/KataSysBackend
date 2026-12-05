import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEmptyDatabase,
  createAccount,
  createPurchaseOrder,
  receivePurchaseOrder,
  updatePurchaseOrder,
  cancelPurchaseOrder,
} from '../src/domain/businessLogic.js'

function shopWithSupplier() {
  const empty = createEmptyDatabase()
  const { database, record } = createAccount(empty, 'supplier', { name: 'Milli Fashion', supplierCode: 'MF', openingBalance: 0 })
  return { database, supplier: record }
}

const lines = [
  { productName: 'Dhanak Cutdana V-114', code: 'DC-114', unit: 'Thaan', orderedQty: 60, unitPrice: 1000, salePrice: 1400 },
  { productName: 'Milli Velvet V-69', code: 'MV-69', unit: 'Thaan', orderedQty: 24, unitPrice: 2000, salePrice: 2600 },
]

test('placing an order owes the supplier nothing until the goods arrive', () => {
  const { database, supplier } = shopWithSupplier()
  const { database: after, record: order } = createPurchaseOrder(database, {
    supplierId: supplier.id, date: '2026-12-04', expectedDate: '2026-12-10', biltyNumber: 'BL-900', items: lines,
  })

  assert.equal(order.orderNumber, 'PO-0001')
  assert.equal(order.status, 'ordered')
  assert.equal(order.total, 108000, '60 x 1000 plus 24 x 2000')
  assert.equal(after.suppliers.find((entry) => entry.id === supplier.id).balance, 0, 'an order is not a due')
  assert.equal(after.products.length, 0, 'nothing enters stock before it arrives')
  assert.equal(after.purchases.length, 0)
})

test('an advance leaves the drawer and issues the cheque, and the order keeps the link', () => {
  const { database, supplier } = shopWithSupplier()
  const { database: after, record: order } = createPurchaseOrder(database, {
    supplierId: supplier.id, date: '2026-12-04', items: lines,
    advance: {
      cash: 20000, cheque: 30000,
      cheques: [{ number: '551122', bank: 'HBL', amount: 30000, issued: '2026-12-04', dueDate: '2026-12-25' }],
    },
  })

  // Cash out of the drawer counts at once; the cheque only counts once it clears, which is
  // how every other supplier payment in the shop already behaves.
  assert.equal(after.suppliers.find((entry) => entry.id === supplier.id).balance, -20000, 'the supplier now holds our advance')
  const cheque = after.cheques.find((entry) => entry.number === '551122')
  assert.equal(cheque.direction, 'given')
  assert.equal(cheque.partyId, supplier.id)
  assert.equal(cheque.status, 'Pending')
  assert.equal(order.advancePaymentIds.length, 1)
  assert.equal(after.payments.some((entry) => entry.method === 'cash' && entry.amount === 20000), true)
})

test('an advance cannot be larger than the order it is paid against', () => {
  const { database, supplier } = shopWithSupplier()
  assert.throws(
    () => createPurchaseOrder(database, { supplierId: supplier.id, date: '2026-12-04', items: lines, advance: { cash: 200000 } }),
    /advance cannot be more than the value of the order/,
  )
})

test('goods arriving in parts move stock and the supplier due, and close the order at the end', () => {
  const { database, supplier } = shopWithSupplier()
  const placed = createPurchaseOrder(database, { supplierId: supplier.id, date: '2026-12-04', items: lines })
  const order = placed.record
  const [first, second] = order.items

  const partial = receivePurchaseOrder(placed.database, {
    orderId: order.id, date: '2026-12-05', biltyNumber: 'BL-901',
    items: [{ lineId: first.lineId, receivedQty: 40, damagedQty: 5 }],
  })
  assert.equal(partial.record.status, 'partial')
  assert.equal(partial.record.items[0].receivedQty, 40)
  assert.equal(partial.record.items[0].damagedQty, 5, 'damaged goods are recorded but never enter stock')
  const product = partial.database.products.find((entry) => entry.name === 'Dhanak Cutdana V-114')
  assert.equal(product.stockQuantity, 40)
  assert.equal(partial.database.suppliers.find((entry) => entry.id === supplier.id).balance, 40000, 'only what arrived is owed')
  assert.equal(partial.database.purchases.length, 1, 'it goes in as an ordinary delivery')
  assert.ok(partial.record.receivingLogs[0].batchNumber, 'the lot keeps its receiving batch')

  const rest = receivePurchaseOrder(partial.database, {
    orderId: order.id, date: '2026-12-06',
    items: [{ lineId: first.lineId, receivedQty: 15 }, { lineId: second.lineId, receivedQty: 24 }],
  })
  assert.equal(rest.record.status, 'completed')
  // Each lot keeps its own receiving batch, the way every delivery in this shop does, so the
  // 15 that came later sit in their own row rather than merging into the first 40.
  const rows = rest.database.products.filter((entry) => entry.name === 'Dhanak Cutdana V-114')
  assert.equal(rows.reduce((sum, entry) => sum + entry.stockQuantity, 0), 55)
  assert.equal(new Set(rows.map((entry) => entry.batchNumber)).size, rows.length, 'every row carries its own batch')
  assert.equal(rest.database.suppliers.find((entry) => entry.id === supplier.id).balance, 103000)
})

test('more cannot be received than was ordered', () => {
  const { database, supplier } = shopWithSupplier()
  const placed = createPurchaseOrder(database, { supplierId: supplier.id, date: '2026-12-04', items: lines })
  assert.throws(
    () => receivePurchaseOrder(placed.database, { orderId: placed.record.id, date: '2026-12-05', items: [{ lineId: placed.record.items[0].lineId, receivedQty: 61 }] }),
    /More Dhanak Cutdana V-114 is arriving than was ordered/,
  )
})

test('an order can be edited until the goods are in, and never below what already arrived', () => {
  const { database, supplier } = shopWithSupplier()
  const placed = createPurchaseOrder(database, { supplierId: supplier.id, date: '2026-12-04', items: lines })
  const [first, second] = placed.record.items
  const partial = receivePurchaseOrder(placed.database, { orderId: placed.record.id, date: '2026-12-05', items: [{ lineId: first.lineId, receivedQty: 40 }] })

  const edited = updatePurchaseOrder(partial.database, {
    orderId: placed.record.id, expectedDate: '2026-12-20', biltyNumber: 'BL-999',
    items: [{ ...first, orderedQty: 50 }, { ...second, orderedQty: 30 }],
  })
  assert.equal(edited.record.biltyNumber, 'BL-999')
  assert.equal(edited.record.total, 110000)
  assert.equal(edited.record.items[0].receivedQty, 40, 'editing never loses what has arrived')

  assert.throws(
    () => updatePurchaseOrder(partial.database, { orderId: placed.record.id, items: [{ ...first, orderedQty: 10 }, second] }),
    /cannot be ordered down to 10/,
  )
  assert.throws(
    () => updatePurchaseOrder(partial.database, { orderId: placed.record.id, items: [second] }),
    /already arrived against this order, so it cannot be removed/,
  )
})

test('an order is only deleted while nothing has been paid or received against it', () => {
  const { database, supplier } = shopWithSupplier()
  const plain = createPurchaseOrder(database, { supplierId: supplier.id, date: '2026-12-04', items: lines })
  assert.equal(cancelPurchaseOrder(plain.database, { orderId: plain.record.id }).database.purchaseOrders.length, 0)

  const paid = createPurchaseOrder(database, { supplierId: supplier.id, date: '2026-12-04', items: lines, advance: { cash: 5000 } })
  assert.throws(() => cancelPurchaseOrder(paid.database, { orderId: paid.record.id }), /Settle that payment with the supplier/)

  const received = receivePurchaseOrder(plain.database, { orderId: plain.record.id, date: '2026-12-05', items: [{ lineId: plain.record.items[0].lineId, receivedQty: 1 }] })
  assert.throws(() => cancelPurchaseOrder(received.database, { orderId: plain.record.id }), /supplier return screen/)
})

// An order is the promise of a delivery, so it has to carry everything a delivery carries.
// Anything the order drops is lost for good once the goods arrive and the product is made.

test('an order keeps the season, size and Tan length that receiving needs', () => {
  const { database, supplier } = shopWithSupplier()
  const { record } = createPurchaseOrder(database, {
    supplierId: supplier.id,
    items: [{ productName: 'Lawn Suit', code: 'LS-1', orderedQty: 10, unitPrice: 900, salePrice: 1300, season: 'Winter', size: 'M', brandName: 'Milli' }],
  })
  const [line] = record.items
  assert.equal(line.season, 'Winter')
  assert.equal(line.size, 'M')
  assert.equal(line.brandName, 'Milli')
  assert.equal(line.salePrice, 1300)
})

test('a Tan cannot be ordered without the details that receiving demands', () => {
  const { database, supplier } = shopWithSupplier()
  const tan = (extra) => () => createPurchaseOrder(database, {
    supplierId: supplier.id,
    items: [{ productName: 'Dhanak', code: 'D-1', orderedQty: 5, unitPrice: 2400, salePrice: 3000, productType: 'tan', ...extra }],
  })
  assert.throws(tan({}), /needs a Tan type/)
  assert.throws(tan({ tanType: 'Cutdana' }), /meters per Tan/)
  // With both in hand the order is accepted and remembers them.
  const { record } = tan({ tanType: 'Cutdana', metersPerTan: 12 })()
  assert.equal(record.items[0].tanType, 'Cutdana')
  assert.equal(record.items[0].metersPerTan, 12)
})

test('a Tan order can actually be received, and the product keeps its Tan details', () => {
  const { database, supplier } = shopWithSupplier()
  const placed = createPurchaseOrder(database, {
    supplierId: supplier.id,
    items: [{ productName: 'Dhanak', code: 'D-1', orderedQty: 5, unitPrice: 2400, salePrice: 3600, productType: 'tan', tanType: 'Cutdana', metersPerTan: 12, season: 'Summer' }],
  })
  const received = receivePurchaseOrder(placed.database, {
    orderId: placed.record.id, date: '2026-12-05',
    items: [{ lineId: placed.record.items[0].lineId, receivedQty: 5 }],
  })
  const product = received.database.products.find((entry) => entry.code === 'D-1')
  assert.ok(product, 'the goods became a stock product')
  assert.equal(product.productType, 'tan')
  assert.equal(product.tanType, 'Cutdana')
  assert.equal(product.metersPerTan, 12)
  assert.equal(product.season, 'Summer')
  // Per-meter prices are worked out from the length, exactly as a delivery does it.
  assert.equal(product.buyPricePerMeter, 200)
  assert.equal(product.salePricePerMeter, 300)
})

test('a plain order passes the season and sale price on to the stock it becomes', () => {
  const { database, supplier } = shopWithSupplier()
  const placed = createPurchaseOrder(database, {
    supplierId: supplier.id,
    items: [{ productName: 'Lawn Suit', code: 'LS-1', orderedQty: 10, unitPrice: 900, salePrice: 1300, season: 'Winter', brandName: 'Milli' }],
  })
  const received = receivePurchaseOrder(placed.database, {
    orderId: placed.record.id, date: '2026-12-05',
    items: [{ lineId: placed.record.items[0].lineId, receivedQty: 4 }],
  })
  const product = received.database.products.find((entry) => entry.code === 'LS-1')
  assert.equal(product.season, 'Winter')
  assert.equal(product.brandName, 'Milli')
  assert.equal(product.salePrice, 1300)
  assert.equal(product.stockQuantity, 4)
})

test('an advance can be part cash, part bank and several cheques at once', () => {
  const { database, supplier } = shopWithSupplier()
  const { database: after, record } = createPurchaseOrder(database, {
    supplierId: supplier.id,
    items: lines,
    advance: {
      cash: 5000, bank: 3000, cheque: 20000,
      bankDetails: { bankName: 'HBL' },
      cheques: [
        { number: 'CH-1', bank: 'HBL', amount: 12000, issued: '2026-12-05', expectedClearanceDate: '2026-12-20' },
        { number: 'CH-2', bank: 'UBL', amount: 8000, issued: '2026-12-05' },
      ],
    },
  })
  // Both cheques reach the register, pending, owed by the shop to the supplier.
  const issued = after.cheques.filter((entry) => entry.referenceId === record.advancePaymentIds?.[0] || entry.party === 'Milli Fashion')
  assert.equal(issued.length, 2, 'one register entry per cheque')
  assert.deepEqual(issued.map((entry) => entry.number).sort(), ['CH-1', 'CH-2'])
  assert.ok(issued.every((entry) => entry.status === 'Pending' && entry.direction === 'given'))
  assert.equal(issued.reduce((sum, entry) => sum + entry.amount, 0), 20000)
})

test('the cheques on an advance must add up to the cheque part of it', () => {
  const { database, supplier } = shopWithSupplier()
  assert.throws(() => createPurchaseOrder(database, {
    supplierId: supplier.id,
    items: lines,
    advance: {
      cash: 0, bank: 0, cheque: 20000,
      cheques: [{ number: 'CH-1', bank: 'HBL', amount: 12000, issued: '2026-12-05' }],
    },
  }), /add up to the cheque part/)
})

test('two cheques of the same number and bank are refused on one advance', () => {
  const { database, supplier } = shopWithSupplier()
  assert.throws(() => createPurchaseOrder(database, {
    supplierId: supplier.id,
    items: lines,
    advance: {
      cash: 0, bank: 0, cheque: 20000,
      cheques: [
        { number: 'CH-1', bank: 'HBL', amount: 10000, issued: '2026-12-05' },
        { number: 'CH-1', bank: 'HBL', amount: 10000, issued: '2026-12-05' },
      ],
    },
  }), /unique/)
})
