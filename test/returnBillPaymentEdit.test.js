import test from 'node:test'
import assert from 'node:assert/strict'
import { createEmptyDatabase, createSale, processCustomerReturn, updateSaleBill } from '../src/domain/businessLogic.js'

test('payment method can change after a return without changing stock or return records', () => {
  const db = createEmptyDatabase()
  db.customers = [{ id: 'c', name: 'Customer', balance: 0 }]
  db.products = [{ id: 'p', name: 'Suit', code: 'P', stockQuantity: 5, reservedQuantity: 0, averageCost: 50, salePrice: 100 }]
  const sold = createSale(db, { customerId: 'c', items: [{ productId: 'p', quantity: 2, price: 100 }], payments: { cash: 200 } })
  const returned = processCustomerReturn(sold.database, { saleId: sold.record.id, lineId: sold.record.items[0].lineId, quantity: 1, condition: 'sellable', refundType: 'cash' })
  const input = { saleId: sold.record.id, items: sold.record.items, payments: { cash: 0, bank: 200, cheque: 0 }, bankDetails: { bankName: 'Allied Bank' } }
  const result = updateSaleBill(returned.database, input)
  assert.equal(result.record.payments.bank, 200)
  assert.equal(result.record.payments.cash, 0)
  assert.deepEqual(result.database.returns, returned.database.returns)
  assert.deepEqual(result.database.products, returned.database.products)
  assert.deepEqual(result.database.stockMovements, returned.database.stockMovements)
  assert.throws(() => updateSaleBill(returned.database, { ...input, discount: 10 }), /keep its items/)
})
