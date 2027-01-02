import assert from 'node:assert/strict'
import test from 'node:test'
import { calculateDailyClosing, createEmptyDatabase, runDatabaseCommand } from '../src/domain/businessLogic.js'

const today = '2027-01-02'
const past = '2026-12-30'
const context = { businessDate: today, branchId: 'default' }

function shop() {
  const database = createEmptyDatabase()
  database.customers = [{ id: 'customer-1', name: 'Customer One', balance: 0, openingBalance: 0 }]
  database.products = [{ id: 'product-1', name: 'Lawn', code: 'L-1', stockQuantity: 10, reservedQuantity: 0, defectiveQuantity: 0, averageCost: 4, salePrice: 10, active: true }]
  return database
}

const bill = (values = {}) => ({ customerId: 'customer-1', items: [{ productId: 'product-1', quantity: 2, price: 10 }], payments: { cash: 5, bank: 3 }, bankDetails: { bankName: 'HBL' }, ...values })
const open = (database, date) => runDatabaseCommand(database, 'daily-record', { type: 'opening', date, amount: 0 }, context).database

test('a missed bill is saved on its own day everywhere, without that day or today being opened', () => {
  const { database, record } = runDatabaseCommand(shop(), 'create-sale', bill({ backdate: past }), context)
  assert.equal(record.date, past)
  assert.deepEqual(database.payments.map((entry) => entry.date), [past, past])
  assert.deepEqual(database.stockMovements.map((entry) => entry.date), [past])
  assert.equal(database.products[0].stockQuantity, 8)
  assert.equal(database.customers[0].balance, 12)
  assert.equal(calculateDailyClosing(database, past).cashSales, 5)
  assert.equal(calculateDailyClosing(database, today).cashSales, 0)
  assert.match(database.auditHistory.at(-1).description, /with bill date 2026-12-30/)
})

test('a missed bill still goes in after its day was closed', () => {
  const opened = open(shop(), past)
  const closed = runDatabaseCommand(opened, 'daily-record', { type: 'closing', date: past, amount: 0, counted: 0 }, { ...context, actor: { _id: 'u1', role: 'admin' } }).database
  assert.equal(runDatabaseCommand(closed, 'create-sale', bill({ backdate: past }), context).record.date, past)
})

test('future and malformed bill dates are refused', () => {
  const opened = open(shop(), today)
  assert.throws(() => runDatabaseCommand(opened, 'create-sale', bill({ backdate: '2027-01-03' }), context), /cannot be dated in the future/)
  assert.throws(() => runDatabaseCommand(opened, 'create-sale', bill({ backdate: '2016-12-30' }), context), /at most one year back/)
  for (const backdate of ['2026-02-30', '30/12/2026', 20261230]) assert.throws(() => runDatabaseCommand(opened, 'create-sale', bill({ backdate }), context), /valid calendar date/)
})

test('an ordinary bill keeps today and today\u2019s opening rule, whatever date the client sends', () => {
  assert.throws(() => runDatabaseCommand(shop(), 'create-sale', bill({ date: past }), context), /Daily Opening is required/)
  assert.throws(() => runDatabaseCommand(shop(), 'create-sale', bill({ backdate: today }), context), /Daily Opening is required/)
  const { database, record } = runDatabaseCommand(open(shop(), today), 'create-sale', bill({ date: past, idempotencyKey: 'plain' }), context)
  assert.equal(record.date, today)
  assert.doesNotMatch(record.idempotencyFingerprint, /backdate/)
  assert.doesNotMatch(database.auditHistory.at(-1).description, /bill date/)
})

test('sending the same missed bill twice saves it once, and a changed date is not the same bill', () => {
  const input = bill({ backdate: past, idempotencyKey: 'missed-1' })
  const first = runDatabaseCommand(shop(), 'create-sale', input, context)
  const again = runDatabaseCommand(first.database, 'create-sale', input, context)
  assert.equal(again.record.id, first.record.id)
  assert.equal(again.database.sales.length, 1)
  assert.throws(() => runDatabaseCommand(first.database, 'create-sale', { ...input, backdate: '2026-12-29' }, context), /already used for different/)
})
