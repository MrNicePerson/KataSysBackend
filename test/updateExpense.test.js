import test from 'node:test'
import assert from 'node:assert/strict'
import { calculateDailyClosing, createEmptyDatabase, runDatabaseCommand } from '../src/domain/businessLogic.js'
import { requiresUnchangedData } from '../src/store/snapshotStore.js'

const withExpense = (details = {}) => runDatabaseCommand(createEmptyDatabase(), 'finance', {
  type: 'drawing', amount: 50000, method: 'cash', date: '2026-12-28', paidTo: 'Riaz', ...details,
})

test('correcting an expense amount moves the cash totals and records old and new', () => {
  const saved = withExpense()
  const result = runDatabaseCommand(saved.database, 'update-expense', { expenseId: saved.record.id, amount: 5000 })
  assert.equal(result.database.expenses.length, 1)
  assert.equal(result.record.id, saved.record.id)
  assert.equal(result.record.createdAt, saved.record.createdAt)
  assert.equal(result.record.amount, 5000)
  assert.equal(result.record.date, '2026-12-28')
  assert.equal(result.record.category, 'Personal withdrawal')
  assert.equal(result.record.paidTo, 'Riaz')
  assert.equal(calculateDailyClosing(saved.database, '2026-12-28').cashExpenses, 50000)
  assert.equal(calculateDailyClosing(result.database, '2026-12-28').cashExpenses, 5000)
  assert.equal(calculateDailyClosing(result.database, '2026-12-28').expectedCash, -5000)
  const audit = result.database.auditHistory.at(-1)
  assert.equal(audit.type, 'expense-update')
  assert.match(audit.description, /amount Rs\. 50,000 to Rs\. 5,000/)
  assert.equal(saved.database.expenses[0].amount, 50000, 'the previous snapshot is untouched')
})

test('changing the method and date moves the expense out of that day\u2019s cash', () => {
  const saved = withExpense()
  const result = runDatabaseCommand(saved.database, 'update-expense', { expenseId: saved.record.id, method: 'bank', date: '2026-12-27', description: '', paidTo: '' })
  assert.equal(result.record.account, 'bank')
  assert.equal(result.record.paidTo, '')
  assert.equal(calculateDailyClosing(result.database, '2026-12-28').expenseTotal, 0)
  assert.equal(calculateDailyClosing(result.database, '2026-12-27').bankExpenses, 50000)
})

test('an expense edit refuses bad values and unknown entries', () => {
  const { database, record } = withExpense()
  const edit = (input) => () => runDatabaseCommand(database, 'update-expense', { expenseId: record.id, ...input })
  assert.throws(edit({ amount: 0 }), /greater than zero/)
  assert.throws(edit({ amount: -5 }), /zero or greater/)
  assert.throws(edit({ amount: 'abc' }), /zero or greater/)
  assert.throws(edit({ method: 'gold' }), /cash, bank, or cheque/)
  assert.throws(edit({ date: '2026-02-31' }), /valid calendar date/)
  assert.throws(edit({ expenseId: 'missing' }), /could not be found/)
})

test('saving an expense without changes leaves no audit entry', () => {
  const { database, record } = withExpense()
  const result = runDatabaseCommand(database, 'update-expense', { expenseId: record.id, amount: 50000 })
  assert.equal(result.database.auditHistory.length, database.auditHistory.length)
})

test('an expense edit is checked against changes made by other users', () => {
  assert.equal(requiresUnchangedData('update-expense'), true)
  assert.equal(requiresUnchangedData('expense'), false)
})
