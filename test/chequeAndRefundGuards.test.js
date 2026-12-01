import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEmptyDatabase,
  createSale,
  saveDailyRecord,
  updateChequeStatus,
} from '../src/domain/businessLogic.js'
import { returnRefundAmount } from '../src/domain/inputValidation.js'

const DATE = '2026-03-10'

function databaseWithCheque(overrides = {}) {
  const database = createEmptyDatabase()
  database.customers = [{ id: 'cust-1', name: 'Abbas Traders', balance: 5000, active: true }]
  database.cheques = [{
    id: 'chq-1',
    direction: 'received',
    partyType: 'customer',
    partyId: 'cust-1',
    party: 'Abbas Traders',
    amount: 5000,
    number: '000123',
    bank: 'HBL',
    issued: DATE,
    expectedClearanceDate: DATE,
    status: 'Pending',
    sourceType: 'sale',
    referenceId: 'sale-1',
    ...overrides,
  }]
  return database
}

const balanceOf = (database) => database.customers.find((entry) => entry.id === 'cust-1').balance

test('a cleared cheque cannot be replaced or rescheduled, so its balance is never credited twice', () => {
  const cleared = updateChequeStatus(databaseWithCheque(), 'chq-1', 'Cleared').database
  assert.equal(balanceOf(cleared), 0, 'clearing should settle the khata once')
  assert.equal(cleared.cheques[0].appliedToBalance, true)

  assert.throws(() => updateChequeStatus(cleared, 'chq-1', 'Replaced'), /Cannot replace a cheque that has already settled its balance/)
  assert.throws(() => updateChequeStatus(cleared, 'chq-1', 'Rescheduled'), /Cannot reschedule a cheque that has already settled its balance/)
})

test('an unresolved cheque can still be replaced or rescheduled', () => {
  const replaced = updateChequeStatus(databaseWithCheque(), 'chq-1', 'Replaced').database
  assert.equal(replaced.cheques[0].status, 'Replaced')
  assert.equal(balanceOf(replaced), 5000, 'the due stays until a cheque actually clears')

  const rescheduled = updateChequeStatus(databaseWithCheque(), 'chq-1', 'Rescheduled').database
  assert.equal(rescheduled.cheques[0].status, 'Rescheduled')
  assert.equal(balanceOf(rescheduled), 5000)
})

test('a bounced cheque may be replaced, because the bounce already reversed the balance', () => {
  const cleared = updateChequeStatus(databaseWithCheque(), 'chq-1', 'Cleared').database
  const bounced = updateChequeStatus(cleared, 'chq-1', 'Returned').database
  assert.equal(balanceOf(bounced), 5000, 'a bounce should restore the due')
  assert.equal(bounced.cheques[0].appliedToBalance, false)

  const replaced = updateChequeStatus(bounced, 'chq-1', 'Replaced').database
  assert.equal(balanceOf(replaced), 5000, 'replacing a bounced cheque must not move the balance')
})

test('bounce bank charges are posted as a bank expense', () => {
  const cleared = updateChequeStatus(databaseWithCheque(), 'chq-1', 'Cleared').database
  const bounced = updateChequeStatus(cleared, 'chq-1', 'Returned', { bankCharges: 575, bounceDate: DATE }).database

  const charges = bounced.expenses.filter((entry) => entry.category === 'Bank Charges')
  assert.equal(charges.length, 1, 'the charge must reach the expense ledger')
  assert.equal(charges[0].amount, 575)
  assert.equal(charges[0].method, 'bank')
  assert.equal(charges[0].date, DATE)
})

test('a bounce without charges does not create an empty expense', () => {
  const cleared = updateChequeStatus(databaseWithCheque(), 'chq-1', 'Cleared').database
  const bounced = updateChequeStatus(cleared, 'chq-1', 'Returned').database
  assert.equal(bounced.expenses.filter((entry) => entry.category === 'Bank Charges').length, 0)
})

test('daily closing is not blocked by customer cheques due that day', () => {
  const opened = saveDailyRecord(databaseWithCheque(), { type: 'opening', date: DATE, amount: 10000 }).database

  const closed = saveDailyRecord(opened, { type: 'closing', date: DATE, amount: 12000, counted: 12000 }).database
  assert.ok(closed.dailyClosings.some((entry) => entry.date === DATE && entry.type === 'closing'), 'the closing should save while the cheque is still pending')
  assert.equal(closed.cheques[0].status, 'Pending')
})

test('daily closing still requires the opening for the same date', () => {
  assert.throws(
    () => saveDailyRecord(databaseWithCheque(), { type: 'closing', date: DATE, amount: 12000 }),
    /Save the daily opening before recording the daily closing/,
  )
})

test('a Tan sale without an explicit price falls back to the per-meter rate', () => {
  const database = createEmptyDatabase()
  database.products = [{
    id: 'tan-1',
    name: 'Boski',
    code: 'BOS-1',
    productType: 'tan',
    tanType: 'Boski',
    batchNumber: 'B-1',
    metersPerTan: 20,
    stockQuantity: 5,
    reservedQuantity: 0,
    averageCost: 200,
    salePrice: 6000,
    salePricePerMeter: 300,
    active: true,
  }]

  const { record: sale } = createSale(database, {
    date: DATE,
    items: [{ productId: 'tan-1', quantity: 1 }],
    payments: { cash: 6000 },
  })

  assert.equal(sale.items[0].unitPrice, 300, 'the per-meter rate must be used, not the whole-Tan price')
  assert.equal(sale.items[0].lineTotal, 6000, '1 Tan x 20 m x Rs. 300 = Rs. 6000')
})

test('a Tan refund on a legacy line without lineTotal measures the discount per meter', () => {
  // Older rows were saved without lineTotal, so the fallback subtotal has to apply the
  // same metersPerTan factor the refund amount does, or the discount share comes out high.
  const line = { productType: 'tan', metersPerTan: 20, quantity: 1, unitPrice: 300 }
  const sale = { items: [line], discount: 600 }

  // Subtotal is 1 x 20 m x Rs. 300 = Rs. 6000, so a Rs. 600 discount is 10% off.
  assert.equal(returnRefundAmount(sale, line, 1), 5400)
})
