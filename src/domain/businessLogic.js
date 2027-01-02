import { productEditToken, purchaseEditToken } from './stockEditToken.js'
import { paymentPromiseStates, validatePaymentPromises } from './paymentPromises.js'
import { requireDate, returnRefundAmount, validateBackupNumbers } from './inputValidation.js'
import { nextReceivingBatch, receivingLabel } from './receiving.js'

export const APP_DB_VERSION = 2

export function createEmptyDatabase() {
  return {
    version: APP_DB_VERSION,
    products: [],
    tanTypes: [],
    categories: [],
    customers: [],
    suppliers: [],
    sales: [],
    purchases: [],
    purchaseOrders: [],
    returns: [],
    supplierReturns: [],
    payments: [],
    accountAdjustments: [],
    cheques: [],
    expenses: [],
    heldOrders: [],
    claims: [],
    stockMovements: [],
    stockAudits: [],
    dailyClosings: [],
    settings: {},
    business: {},
    counters: {},
    auditHistory: [],
    financeEntries: [],
    installments: [],
    bankAccounts: [],
    bankTransactions: [],
    bankBalanceRecords: [],
  }
}

const now = () => new Date().toISOString()
export const localDateString = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
export const businessDateString = (date = new Date(), timeZone = process.env.BUSINESS_TIMEZONE || 'Asia/Karachi') => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date)
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}
export const DEFAULT_BRANCH_ID = 'default'
export const normalizeBranchId = (value) => String(value || DEFAULT_BRANCH_ID)
const recordMatchesBranch = (entry, branchId) => normalizeBranchId(entry?.branchId) === normalizeBranchId(branchId)
export function saleDayStatus(database, { date = businessDateString(), branchId = DEFAULT_BRANCH_ID } = {}) {
  const normalizedBranchId = normalizeBranchId(branchId)
  const records = database.dailyClosings || []
  const openingCompleted = records.some((entry) => entry.date === date && entry.type === 'opening' && recordMatchesBranch(entry, normalizedBranchId))
  const closingCompleted = records.some((entry) => entry.date === date && entry.type === 'closing' && recordMatchesBranch(entry, normalizedBranchId))
  const reason = !openingCompleted
    ? "Daily Opening is required before creating a new sale. Please complete today's opening first."
    : closingCompleted
      ? 'Daily Closing has already been completed for this business date. New sales are not allowed.'
      : ''
  return { date, branchId: normalizedBranchId, openingCompleted, closingCompleted, canCreateSale: !reason, reason }
}
export function assertSaleDayOpen(database, context = {}) {
  const status = saleDayStatus(database, context)
  if (!status.canCreateSale) throw new Error(status.reason)
  return status
}
// A bill written in the pad on an earlier day and entered now keeps the day it was made. It does
// not wait on that day's opening or closing: a finalized closing can never be deleted, so holding
// the bill to it would leave the missed bill with no way in. Returns '' for an ordinary bill.
export function saleBackdate(input, businessDate = businessDateString()) {
  if (!input.backdate) return ''
  const date = requireDate(input.backdate)
  if (date > businessDate) throw new Error('A bill cannot be dated in the future.')
  // Far older than any missed bill, so it is a slip in the year.
  if (date < `${Number(businessDate.slice(0, 4)) - 1}${businessDate.slice(4)}`) throw new Error('A bill can be dated at most one year back.')
  return date === businessDate ? '' : date
}
const dateOf = (value) => requireDate(value || localDateString())
const amountOf = (value) => {
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Amounts must be zero or greater.')
  return amount
}
const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100
const positiveQuantity = (value) => {
  const quantity = Number(value)
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error('Quantity must be a positive whole number.')
  return quantity
}
const nonnegativeWholeQuantity = (value) => {
  const quantity = Number(value)
  if (!Number.isInteger(quantity) || quantity < 0) throw new Error('Stock quantity must be a non-negative whole number.')
  return quantity
}
const makeId = (prefix) => `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
const record = (prefix, values) => ({ createdAt: now(), ...values, id: makeId(prefix) })
export function receivingBatchNumber(database, supplier, date) {
  return nextReceivingBatch(database, supplier, date).batchNumber
}

function addAudit(database, type, referenceId, description) {
  return [...database.auditHistory, record('audit', { type, referenceId, description, date: now() })]
}

function updateBalance(rows, id, delta) {
  if (!id) return rows
  let found = false
  const updated = rows.map((row) => {
    if (row.id !== id) return row
    found = true
    return { ...row, balance: Number(row.balance ?? row.openingBalance ?? 0) + delta }
  })
  if (!found) throw new Error('The selected account could not be found.')
  return updated
}

function getProduct(products, item) {
  let product
  if (item.productId) {
    product = products.find((entry) => entry.id === item.productId)
    if (!product) throw new Error('The selected stock item could not be found. Refresh the item list and choose it again.')
  } else {
    const code = String(item.productCode ?? item.code ?? '').trim().toLowerCase()
    const name = String(item.name ?? item.productName ?? '').trim().toLowerCase()
    const matches = code ? products.filter((entry) => entry.code?.trim().toLowerCase() === code) : products.filter((entry) => entry.name?.trim().toLowerCase() === name)
    if (matches.length > 1) throw new Error('This article exists in multiple stock batches. Select the exact batch before continuing.')
    product = matches[0]
  }
  if (!product) throw new Error(`Product “${item.name ?? item.productName ?? item.code ?? 'unknown'}” was not found in stock.`)
  if (product.active === false) throw new Error(`${product.name} is inactive and cannot be sold.`)
  return product
}

function addMovement(database, { productId, type, quantity, referenceId, date, note }) {
  return [...database.stockMovements, record('move', { productId, type, quantity, referenceId, date, note })]
}

function addPayment(database, payment) {
  return [...database.payments, record('payment', { ...payment, date: dateOf(payment.date), createdAt: now() })]
}

function validateSplits(total, payments) {
  const cash = amountOf(payments?.cash ?? 0)
  const bank = amountOf(payments?.bank ?? 0)
  const cheque = amountOf(payments?.cheque ?? 0)
  if (cash + bank > total + 0.005) throw new Error('Cash and bank payments cannot exceed the bill total.')
  if (cheque > total + 0.005) throw new Error('Cheque amount cannot exceed the bill total.')
  return { cash, bank, cheque, credit: Math.max(0, total - cash - bank) }
}

export function createSale(database, input, { actor = null } = {}) {
  if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Add at least one item before saving the sale.')
  const idempotencyKey = String(input.idempotencyKey || '').trim()
  if (input.items.some((item) => item.oldItemReturn) && !idempotencyKey) throw new Error('An old return requires a submission key.')
  const idempotencyFingerprint = idempotencyKey ? JSON.stringify({
    customerId: input.customerId || null,
    customer: input.customer || '',
    walkInCustomerDetails: input.walkInCustomerDetails || null,
    items: input.items.map((item) => ({
      productId: item.productId || null,
      quantity: item.quantity,
      price: item.price ?? item.unitPrice,
      isReturn: Boolean(item.isReturn || item.returnQuantity),
      returnQuantity: item.returnQuantity,
      originalSaleId: item.originalSaleId || null,
      originalSaleLineId: item.originalSaleLineId || null,
      returnCondition: item.returnCondition || '',
      oldItemReturn: Boolean(item.oldItemReturn), name: item.name || '', code: item.code || '', supplierId: item.supplierId || '', purchaseCost: item.purchaseCost, returnValue: item.returnValue, reason: item.reason || '',
    })),
    discount: input.discount ?? 0,
    payments: {
      cash: input.payments?.cash ?? 0,
      bank: input.payments?.bank ?? input.payments?.bankTransfer ?? 0,
      cheque: input.payments?.cheque ?? 0,
    },
    bankDetails: input.bankDetails || null,
    cheque: input.cheque || null,
    cheques: input.cheques || [],
    paymentPromises: (input.paymentPromises || []).filter((row) => row.dueDate || String(row.amount ?? '').trim()).map(({ dueDate, amount }) => ({ dueDate, amount: Number(amount) })),
    refundType: input.refundType || 'cash',
    // Only when sent, so bills saved before this field existed still match their own replay.
    ...(input.backdate ? { backdate: input.backdate } : {}),
  }) : ''
  if (idempotencyKey) {
    const existing = database.sales.find((sale) => sale.idempotencyKey === idempotencyKey)
    if (existing) {
      if (existing.idempotencyFingerprint !== idempotencyFingerprint) throw new Error('This sale submission key was already used for different transaction details.')
      return { database, record: existing }
    }
  }
  const saleInputs = input.items.filter((item) => !item.isReturn)
  const returnInputs = input.items.filter((item) => item.isReturn || item.returnQuantity)
  const saleItems = saleInputs.map((item) => {
    const quantity = positiveQuantity(item.quantity)
    const product = getProduct(database.products, item)
    const unitPrice = amountOf(item.price ?? item.unitPrice ?? (product.productType === 'tan' ? product.salePricePerMeter : product.salePrice))
    const reserved = Number(product.reservedQuantity || 0)
    if (Number(product.stockQuantity || 0) - reserved < quantity) throw new Error(`Not enough available stock for ${product.name}.`)
    if (product.productType === 'tan' && (!(Number(product.metersPerTan) > 0) || !(Number(product.salePricePerMeter) >= 0))) throw new Error('Tan stock is missing valid length or price details.')
    const tan = product.productType === 'tan'
    const lineTotal = tan ? quantity * Number(product.metersPerTan) * unitPrice : quantity * unitPrice
    return { lineId: makeId('line'), productId: product.id, code: product.code ?? '', name: product.name, productType: tan ? 'tan' : 'suit', tanType: product.tanType || '', batchNumber: product.batchNumber || '', metersPerTan: tan ? Number(product.metersPerTan) : undefined, quantity, price: unitPrice, unitPrice, unitCostAtSale: Number(product.averageCost || 0), lineTotal }
  })
  const subtotal = saleItems.reduce((sum, item) => sum + item.lineTotal, 0)
  for (const product of database.products) {
    const requested = saleItems.filter((item) => item.productId === product.id).reduce((sum, item) => sum + item.quantity, 0)
    if (Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0) < requested) throw new Error(`Not enough available stock for ${product.name}.`)
  }
  const returnItems = returnInputs.map((item) => {
    if (item.oldItemReturn) {
      const name = String(item.name || '').trim()
      const code = String(item.code || '').trim()
      if (typeof item.name !== 'string' || typeof item.code !== 'string' || !name || !code) throw new Error('Old returns require an item name / brand and article code.')
      const supplier = database.suppliers.find((entry) => entry.id === item.supplierId && entry.active !== false)
      if (!supplier) throw new Error('Choose a valid active supplier for the old return.')
      const supplierCode = String(supplier.supplierCode || '').trim().toUpperCase()
      if (!supplierCode) throw new Error('Add a supplier code before recording an old return.')
      const batchNumber = `${supplierCode}000000`
      if (!['sellable', 'replace', 'damaged'].includes(item.returnCondition)) throw new Error('Choose Return, Replace or Defective.')
      if (!['number', 'string'].includes(typeof item.quantity) || !String(item.quantity).trim()) throw new Error('Quantity must be a positive whole number.')
      const quantity = positiveQuantity(item.quantity)
      if (!Number.isSafeInteger(quantity)) throw new Error('Quantity is too large.')
      if (!['number', 'string'].includes(typeof item.returnValue) || !String(item.returnValue).trim() || !(amountOf(item.returnValue) >= 0.01)) throw new Error('Enter a positive return value per item (at least Rs. 0.01).')
      if (!['number', 'string'].includes(typeof item.purchaseCost) || !String(item.purchaseCost).trim()) throw new Error('Enter the stock valuation cost explicitly (zero is allowed).')
      const purchaseCost = amountOf(item.purchaseCost)
      // Each old return is a separate traceable batch. Never match legacy stock by code alone.
      const product = record('product', { name, code, articleNumber: code, supplierId: supplier.id, supplier: supplier.name,
        productType: 'suit', stockQuantity: 0, defectiveQuantity: 0, reservedQuantity: 0,
        averageCost: purchaseCost, salePrice: amountOf(item.returnValue), active: true,
        sourceType: 'old-customer-return', batchNumber, supplierCode })
      if (!Number.isSafeInteger(Math.round(quantity * Number(item.returnValue) * 100)) || !Number.isSafeInteger(Math.round(quantity * purchaseCost * 100))) throw new Error('Return amount or valuation is too large.')
      return { oldItemReturn: true, product, reason: String(item.reason || '').trim(),
        originalSale: { id: null, number: '', customerId: input.customerId || null, customer: input.customer || '' },
        originalItem: { ...product, productId: product.id, unitCostAtSale: purchaseCost }, quantity,
        condition: item.returnCondition, amount: money(quantity * amountOf(item.returnValue)) }
    }
    const originalSale = database.sales.find((sale) => sale.id === item.originalSaleId && (!input.customerId || sale.customerId === input.customerId))
    if (!originalSale) throw new Error('Each cart return must be linked to a previous sale for this customer.')
    const originalItem = item.originalSaleLineId
      ? originalSale.items.find((entry) => entry.lineId === item.originalSaleLineId)
      : originalSale.items.find((entry) => entry.productId === item.productId || entry.code === item.returnCode)
    if (!originalItem) throw new Error('The returned item is not on the linked sale.')
    const quantity = positiveQuantity(item.returnQuantity ?? item.quantity)
    const alreadyReturned = database.returns.filter((entry) => entry.saleId === originalSale.id && (entry.lineId ? entry.lineId === originalItem.lineId : entry.productId === originalItem.productId)).reduce((sum, entry) => sum + Number(entry.quantity || 0), 0)
    if (alreadyReturned + quantity > originalItem.quantity) throw new Error('Return quantity exceeds the amount sold and not yet returned.')
    return { originalSale, originalItem, quantity, condition: item.returnCondition || 'sellable', amount: returnRefundAmount(originalSale, originalItem, quantity, alreadyReturned) }
  })
  for (let i = 0; i < returnItems.length; i += 1) {
    if (returnItems[i].oldItemReturn) continue
    const current = returnItems.slice(0, i).filter((entry) => entry.originalItem.lineId === returnItems[i].originalItem.lineId && entry.originalSale.id === returnItems[i].originalSale.id).reduce((sum, entry) => sum + entry.quantity, 0)
    const already = database.returns.filter((entry) => entry.saleId === returnItems[i].originalSale.id && entry.lineId === returnItems[i].originalItem.lineId).reduce((sum, entry) => sum + Number(entry.quantity || 0), 0)
    if (already + current + returnItems[i].quantity > returnItems[i].originalItem.quantity) throw new Error('Combined return quantities exceed the amount sold.')
    returnItems[i].amount = returnRefundAmount(returnItems[i].originalSale, returnItems[i].originalItem, returnItems[i].quantity, already + current)
  }
  const discount = amountOf(input.discount ?? 0)
  if (discount > subtotal) throw new Error('Discount cannot exceed the subtotal.')
  const returnTotal = returnItems.reduce((sum, item) => sum + item.amount, 0)
  const saleTotal = subtotal - discount
  const settlementBalance = saleTotal - returnTotal
  const total = Math.max(0, settlementBalance)
  const refundDue = Math.max(0, -settlementBalance)
  const refundType = input.refundType === 'cash' ? 'cash' : 'khata'
  const split = validateSplits(total, input.payments)
  if (split.cash + split.bank + split.cheque > total + 0.005) throw new Error('Combined cash, bank and cheque payments cannot exceed the bill total.')
  const submittedCheques = Array.isArray(input.cheques) ? input.cheques : input.cheque ? [input.cheque] : []
  const chequeEntries = split.cheque > 0 ? submittedCheques.map((entry) => ({
    number: String(entry.number || entry.chequeNumber || '').trim(),
    bank: String(entry.bank || entry.bankName || '').trim(),
    amount: amountOf(entry.amount ?? (submittedCheques.length === 1 ? split.cheque : 0)),
    issued: dateOf(entry.issued || entry.chequeDate || input.date),
    expectedClearanceDate: entry.expectedClearanceDate || entry.dueDate ? dateOf(entry.expectedClearanceDate || entry.dueDate) : '',
  })) : []
  if (split.cheque > 0 && !chequeEntries.length) throw new Error('Add at least one cheque for the cheque payment.')
  if (chequeEntries.some((entry) => !entry.number || !entry.bank || entry.amount <= 0)) throw new Error('Each cheque needs a number, bank and positive amount.')
  if (Math.abs(chequeEntries.reduce((sum, entry) => sum + entry.amount, 0) - split.cheque) > 0.005) throw new Error('Cheque amounts must add up to the cheque payment amount.')
  if (new Set(chequeEntries.map((entry) => `${entry.bank.toLowerCase()}|${entry.number.toLowerCase()}`)).size !== chequeEntries.length) throw new Error('Cheque numbers must be unique within this sale.')
  let customerId = input.customerId && input.customerId !== 'walk-in' ? input.customerId : null
  let customers = database.customers
  let createdWalkInCustomer = null
  if (customerId && !customers.some((entry) => entry.id === customerId && entry.active !== false)) throw new Error('Choose an active saved customer.')
  if (split.credit > 0 && !customerId) {
    const details = input.walkInCustomerDetails || input.customerDetails || {}
    const name = String(details.name || input.customer || '').trim()
    const phone = String(details.phone || input.customerPhone || '').trim()
    const address = String(details.address || input.customerAddress || '').trim()
    if (!name || name.toLowerCase() === 'walk-in customer') throw new Error('Enter the walk-in customer name before saving a sale to Khata.')
    const duplicate = customers.find((entry) => entry.active !== false && String(entry.name || '').trim().toLowerCase() === name.toLowerCase())
    if (duplicate) {
      const duplicatePhone = String(duplicate.phone || duplicate.mobile || duplicate.mobileNumber || duplicate.phoneNumber || '').replace(/\D/g, '')
      if (phone && duplicatePhone && phone.replace(/\D/g, '') === duplicatePhone) customerId = duplicate.id
      else throw new Error('A customer with this name already exists. Select the saved customer before using Khata.')
    } else {
      createdWalkInCustomer = record('customer', { name, phone, address, openingBalance: 0, balance: 0, active: true })
      customers = [createdWalkInCustomer, ...customers]
      customerId = createdWalkInCustomer.id
    }
  }
  if (split.credit > 0 && !customerId) throw new Error('Choose or enter a customer before saving a sale to Khata.')
  for (const item of returnItems) if (item.oldItemReturn) {
    item.originalSale.customerId = customerId
    item.originalSale.customer = customers.find((entry) => entry.id === customerId)?.name || String(input.customer || '')
  }
  const bankDetails = split.bank > 0 ? {
    bankName: String(input.bankDetails?.bankName || '').trim(),
    accountNumber: String(input.bankDetails?.accountNumber || '').trim(),
    amount: split.bank,
  } : null
  const paymentPromises = validatePaymentPromises(input.paymentPromises, { customerId, customers, due: split.credit })
  const sale = record('sale', {
    number: input.number || `INV-${String((database.counters?.sale || 0) + 1).padStart(4, '0')}`,
    date: dateOf(input.date),
    branchId: normalizeBranchId(input.branchId),
    customerId,
    customer: input.customer || customers.find((entry) => entry.id === customerId)?.name || 'Walk-in customer',
    customerDetails: input.customerDetails || input.walkInCustomerDetails || null,
    customerPhone: input.customerPhone || '',
    customerAddress: input.customerAddress || '',
    padInvoiceNumber: input.padInvoiceNumber || input.paidInvoiceNumber || '',
    items: [...saleItems, ...returnItems.map(({ originalSale, originalItem, quantity, condition, amount, oldItemReturn, product, reason }) => ({ oldItemReturn: Boolean(oldItemReturn), sourceType: oldItemReturn ? 'old-customer-return' : 'customer-return', supplierId: product?.supplierId || null, reason: reason || '', lineId: makeId('line'), productId: originalItem.productId, code: originalItem.code, name: `Return · ${originalItem.name}`, productType: originalItem.productType || 'suit', tanType: originalItem.tanType || '', batchNumber: originalItem.batchNumber || '', metersPerTan: originalItem.metersPerTan, quantity, price: originalItem.productType === 'tan' ? -Number(originalItem.price ?? originalItem.unitPrice ?? 0) : -amount / quantity, unitPrice: originalItem.productType === 'tan' ? -Number(originalItem.unitPrice ?? originalItem.price ?? 0) : -amount / quantity, unitCostAtSale: Number(originalItem.unitCostAtSale || 0), lineTotal: -amount, isReturn: true, returnCondition: condition, originalSaleId: originalSale.id, originalSaleLineId: originalItem.lineId }))],
    subtotal,
    discount,
    returnTotal,
    saleTotal,
    total,
    refundDue,
    refundType: refundDue > 0 ? refundType : '',
    ...(idempotencyKey ? { idempotencyKey, idempotencyFingerprint } : {}),
    payments: { cash: split.cash, bank: split.bank, cheque: split.cheque },
    cheques: chequeEntries,
    bankDetails,
    paid: split.cash + split.bank,
    due: split.credit,
    paymentPromises: paymentPromises.map((promise) => ({ ...promise, id: makeId('promise'), customerId, status: 'scheduled' })),
    paymentDue: input.paymentDue || '',
    status: split.credit > 0 ? 'credit' : 'paid',
  })
  let products = [...database.products, ...returnItems.filter((item) => item.oldItemReturn).map((item) => item.product)].map((product) => {
    const sold = saleItems.filter((item) => item.productId === product.id).reduce((sum, item) => sum + item.quantity, 0)
    const returnedSellable = returnItems.filter((item) => item.originalItem.productId === product.id && (item.condition === 'sellable' || item.oldItemReturn && item.condition === 'replace')).reduce((sum, item) => sum + item.quantity, 0)
    const returnedDefective = returnItems.filter((item) => item.originalItem.productId === product.id && item.condition !== 'sellable' && !(item.oldItemReturn && item.condition === 'replace')).reduce((sum, item) => sum + item.quantity, 0)
    return sold || returnedSellable || returnedDefective ? { ...product, stockQuantity: Number(product.stockQuantity || 0) - sold + returnedSellable, defectiveQuantity: Number(product.defectiveQuantity || 0) + returnedDefective } : product
  })
  let stockMovements = database.stockMovements
  for (const item of saleItems) stockMovements = addMovement({ ...database, stockMovements }, { productId: item.productId, type: 'sale', quantity: -item.quantity, referenceId: sale.id, date: sale.date, note: sale.number || 'Sale' })
  let returnRecords = []
  let claims = database.claims
  for (const item of returnItems) {
    const returnRecord = record('return', { saleId: item.originalSale.id, saleNumber: item.originalSale.number, adjustmentSaleId: sale.id, customerId: item.originalSale.customerId, productId: item.originalItem.productId, lineId: item.originalItem.lineId, code: item.originalItem.code, itemName: item.originalItem.name, productType: item.originalItem.productType || 'suit', tanType: item.originalItem.tanType || '', batchNumber: item.originalItem.batchNumber || '', metersPerTan: item.originalItem.metersPerTan, quantity: item.quantity, unitPrice: item.amount / item.quantity, amount: item.amount, condition: item.condition, refundType: refundDue > 0 ? refundType : 'sale-adjustment', date: sale.date })
    returnRecords.push(returnRecord)
    Object.assign(returnRecord, { sourceType: item.oldItemReturn ? 'old-customer-return' : 'customer-return',
      customer: sale.customer,
      supplierId: item.product?.supplierId || products.find((entry) => entry.id === item.originalItem.productId)?.supplierId || null,
      unitCostAtSale: Number(item.originalItem.unitCostAtSale || 0), reason: item.reason || '',
      // The bill already offsets the purchase. Only the excess settles separately.
      settlementAmount: returnTotal ? money(item.amount / returnTotal * refundDue) : 0 })
    if (item.oldItemReturn) products = products.map((product) => product.id === item.originalItem.productId
      ? { ...product, sourceReturnId: returnRecord.id, adjustmentSaleId: sale.id, customerId: sale.customerId } : product)
    stockMovements = addMovement({ ...database, stockMovements }, { productId: item.originalItem.productId, type: item.oldItemReturn ? (item.condition === 'damaged' ? 'old-customer-return-defective' : 'old-customer-return') : item.condition === 'sellable' ? 'customer-return' : 'customer-return-defective', quantity: item.quantity, referenceId: returnRecord.id, date: sale.date, note: item.oldItemReturn ? `Old customer return (${sale.number}), supplier ${item.product.supplierId}` : item.originalSale.number })
    if (item.condition === 'damaged') {
      const product = products.find((entry) => entry.id === item.originalItem.productId)
      const claim = record('claim', {
        productId: item.originalItem.productId,
        productName: item.originalItem.name,
        quantity: item.quantity,
        amount: 0,
        description: `Defective product returned by customer on sale ${item.originalSale.number || item.originalSale.id}`,
        date: sale.date,
        status: 'Pending',
        physicalStatus: 'quarantine',
        financialStatus: 'not-applicable',
        sourceType: 'customer-return',
        sourceReturnId: returnRecord.id,
        sourceSaleId: item.originalSale.id,
        saleNumber: item.originalSale.number || '',
        customerId: item.originalSale.customerId || null,
        customer: item.originalSale.customer || '',
        supplierId: product?.supplierId || null,
        supplier: database.suppliers.find((entry) => entry.id === product?.supplierId)?.name || '',
        inventoryManagedBySource: true,
        createdById: String(actor?._id || actor?.id || ''),
        createdByName: actor?.name || '',
      })
      claims = [claim, ...claims]
      if (item.oldItemReturn) Object.assign(claim, { sourceType: 'old-customer-return', returnValue: item.amount, inventoryManagedBySource: false, description: item.reason || 'Old customer return' })
    }
  }
  if (sale.customerId && (split.credit > 0 || refundType === 'khata' && refundDue > 0)) {
    customers = updateBalance(customers, sale.customerId, split.credit - (refundType === 'khata' ? refundDue : 0))
  }
  let next = { ...database, products, customers, sales: [sale, ...database.sales], returns: [...returnRecords, ...database.returns], claims, stockMovements }
  if (createdWalkInCustomer) next = { ...next, auditHistory: addAudit(next, 'customer', customerId, `Walk-in customer ${createdWalkInCustomer.name} created for a credit sale`) }
  if (split.cash > 0) next = { ...next, payments: addPayment(next, { type: 'customer-payment', method: 'cash', amount: split.cash, customerId: sale.customerId, referenceId: sale.id, date: sale.date }) }
  if (refundDue > 0 && refundType === 'cash') next = { ...next, payments: addPayment(next, { type: 'customer-refund', method: 'cash', amount: refundDue, customerId: sale.customerId, referenceId: sale.id, date: sale.date }) }
  if (split.bank > 0) next = { ...next, payments: addPayment(next, { type: 'customer-payment', method: 'bank', amount: split.bank, bankDetails, customerId: sale.customerId, referenceId: sale.id, date: sale.date }) }
  if (split.cheque > 0) next = { ...next, cheques: [...chequeEntries.map((entry) => record('cheque', { direction: 'received', partyType: 'customer', partyId: sale.customerId, party: sale.customer, ...entry, sourceType: 'sale', referenceId: sale.id, status: 'Pending' })), ...next.cheques] }
  next = { ...next, counters: { ...next.counters, sale: (next.counters.sale || 0) + 1 }, auditHistory: addAudit(next, 'sale', sale.id, `Sale ${sale.number || sale.id} recorded${input.backdate ? ` with bill date ${sale.date}` : ''}`) }
  return { database: next, record: sale }
}

export function receivePurchase(database, input) {
  const idempotencyKey = String(input.idempotencyKey || '').trim()
  const idempotencyFingerprint = idempotencyKey ? JSON.stringify({
    supplierId: input.supplierId,
    date: dateOf(input.date ?? input.arrivalDate),
    padNumber: String(input.padNumber ?? '').trim(),
    items: (input.items || []).map((item) => ({
      productId: item.productId || null,
      existingProductId: item.existingProductId || null,
      productName: item.productName ?? item.name ?? '',
      brandName: item.brandName ?? '',
      code: item.code ?? item.articleNumber ?? '',
      padNumber: item.padNumber ?? '',
      size: item.size ?? '',
      quantity: item.quantity,
      unitCost: item.unitCost ?? item.cost ?? 0,
      salePrice: item.salePrice ?? 0,
      season: item.season || '',
      rackLocation: item.rackLocation ?? item.location ?? '',
      productType: item.productType || 'suit',
      tanType: item.tanType || '',
      tanName: item.tanName || '',
      metersPerTan: item.metersPerTan ?? item.totalMeters ?? null,
      buyPricePerMeter: item.buyPricePerMeter ?? null,
      salePricePerMeter: item.salePricePerMeter ?? null,
    })),
    payments: input.payments || {},
    bankDetails: input.bankDetails || null,
    cheques: input.cheques || [],
  }) : ''
  if (idempotencyKey) {
    const existing = database.purchases.find((entry) => entry.idempotencyKey === idempotencyKey)
    if (existing) {
      if (existing.idempotencyFingerprint !== idempotencyFingerprint) throw new Error('This receiving submission key was already used for different delivery details.')
      return { database, record: existing }
    }
  }
  if (!input.supplierId) throw new Error('Choose a supplier before saving the purchase.')
  if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Add at least one stock item before saving the purchase.')
  const supplier = database.suppliers.find((entry) => entry.id === input.supplierId)
  if (!supplier) throw new Error('The selected supplier could not be found.')
  const receivingDate = dateOf(input.date ?? input.arrivalDate)
  const { batchNumber: generatedBatchNumber, supplierBillNumber } = nextReceivingBatch(database, supplier, receivingDate)
  const purchaseItems = input.items.map((item) => ({
    lineId: item.lineId || makeId('purchase-line'),
    productId: item.productId || null,
    existingProductId: item.existingProductId || null,
    productName: String(item.productName ?? item.name ?? item.code ?? item.articleNumber ?? '').trim(),
    ...(item.brandName != null ? { brandName: String(item.brandName).trim() } : {}),
    code: String(item.code ?? item.articleNumber ?? '').trim(),
    batchNumber: generatedBatchNumber,
    padNumber: String(item.padNumber ?? input.padNumber ?? '').trim(),
    size: String(item.size ?? '').trim(),
    season: String(item.season ?? '').trim(),
    rackLocation: String(item.rackLocation ?? item.location ?? '').trim(),
    quantity: positiveQuantity(item.quantity),
    unitCost: amountOf(item.unitCost ?? item.cost ?? 0),
    salePrice: amountOf(item.salePrice ?? 0),
    productType: item.productType === 'tan' ? 'tan' : 'suit',
    tanType: String(item.tanType || '').trim(),
    tanName: String(item.tanName || '').trim(),
    metersPerTan: item.productType === 'tan' ? Number(item.metersPerTan ?? item.totalMeters) : undefined,
    buyPricePerMeter: item.productType === 'tan' ? Number(item.buyPricePerMeter) : undefined,
    salePricePerMeter: item.productType === 'tan' ? Number(item.salePricePerMeter) : undefined,
  }))
  for (const item of purchaseItems) if (item.productType === 'tan') {
    if (!item.tanType || !item.tanName) throw new Error('Tan type and name are required.')
    if (!Number.isFinite(item.metersPerTan) || item.metersPerTan <= 0) throw new Error('Tan length must be greater than zero meters per Tan.')
    if (!Number.isFinite(item.unitCost) || item.unitCost < 0 || !Number.isFinite(item.salePrice) || item.salePrice < 0) throw new Error('Tan prices must be valid and non-negative.')
    item.productName = item.tanName
    item.buyPricePerMeter = item.unitCost / item.metersPerTan
    item.salePricePerMeter = item.salePrice / item.metersPerTan
  }
  if (purchaseItems.some((item) => item.productId && !database.products.some((product) => product.id === item.productId))) throw new Error('A delivery item points to a stock product that no longer exists.')
  if (purchaseItems.some((item) => !item.productName && (!item.productId || !database.products.some((product) => product.id === item.productId)))) throw new Error('Each delivery item needs an existing product or a product name/article number.')
  const total = purchaseItems.reduce((sum, item) => sum + item.quantity * item.unitCost, 0)
  const cash = amountOf(input.payments?.cash ?? 0)
  const bank = amountOf(input.payments?.bank ?? input.payments?.bankTransfer ?? 0)
  const cheque = amountOf(input.payments?.cheque ?? 0)
  const chequeEntries = Array.isArray(input.cheques) ? input.cheques.map((entry) => ({
    number: String(entry.number || '').trim(),
    bank: String(entry.bank || '').trim(),
    amount: amountOf(entry.amount),
    issued: dateOf(entry.issued ?? input.arrivalDate ?? input.date),
    expectedClearanceDate: entry.expectedClearanceDate || '',
  })) : []
  if (cheque > 0 && !chequeEntries.length) throw new Error('Add at least one cheque for the cheque payment.')
  if (chequeEntries.some((entry) => !entry.number || !entry.bank || !entry.amount)) throw new Error('Each cheque needs a number, bank and positive amount.')
  if (chequeEntries.reduce((sum, entry) => sum + entry.amount, 0) > total + 0.005) throw new Error('Total cheque amount cannot exceed the purchase total.')
  if (chequeEntries.length && Math.abs(chequeEntries.reduce((sum, entry) => sum + entry.amount, 0) - cheque) > 0.005) throw new Error('Cheque entries must add up to the cheque payment amount.')
  if (cash + bank + cheque > total + 0.005) throw new Error('Combined payments cannot exceed the purchase total.')
  let bankDetails = null
  if (bank > 0 || input.bankDetails) {
    const bankName = typeof input.bankDetails?.bankName === 'string' ? input.bankDetails.bankName.trim() : ''
    const accountNumber = typeof input.bankDetails?.accountNumber === 'string' ? input.bankDetails.accountNumber.trim() : ''
    if (!bankName) throw new Error('Select a bank/account or enter a bank name for the bank payment.')
    bankDetails = { bankName, accountNumber, amount: bank }
  }
  const purchase = record('purchase', {
    ...(idempotencyKey ? { idempotencyKey, idempotencyFingerprint } : {}),
    batchNumber: generatedBatchNumber,
    supplierBillNumber,
    padNumber: String(input.padNumber ?? '').trim(),
    supplierId: supplier.id,
    supplier: supplier.name,
    supplierCode: supplier.supplierCode || '',
    date: receivingDate,
    items: purchaseItems,
    total,
    payments: { cash, bank, cheque },
    bankDetails,
    cheques: chequeEntries,
    paid: cash + bank + cheque,
    due: Math.max(0, total - cash - bank - cheque),
  })
  let products = [...database.products]
  let stockMovements = database.stockMovements
  for (const item of purchaseItems) {
    const sameBatch = (entry) => item.productType !== 'tan' && entry.productType !== 'tan' &&
      entry.supplierId === supplier.id &&
      String(entry.batchNumber || '').trim().toLowerCase() === item.batchNumber.toLowerCase()
    const sameText = (left, right) => String(left || '').trim().toLowerCase() === String(right || '').trim().toLowerCase()
    const sameMoney = (left, right) => Math.round((Number(left || 0) + Number.EPSILON) * 100) === Math.round((Number(right || 0) + Number.EPSILON) * 100)
    const sameProductDetails = (entry) => sameBatch(entry)
      && sameText(entry.code, item.code)
      && sameText(entry.name, item.productName)
      && sameText(entry.brandName, item.brandName)
      && sameText(entry.size, item.size)
      && sameText(entry.season, item.season)
      && sameText(entry.rackLocation, item.rackLocation)
      && sameMoney(entry.averageCost, item.unitCost)
      && sameMoney(entry.salePrice, item.salePrice)
    const reusesExistingProduct = Boolean(item.existingProductId && products.some((entry) => entry.id === item.existingProductId && sameProductDetails(entry)))
    const selectedExistingProduct = reusesExistingProduct ? products.find((entry) => entry.id === item.existingProductId) : null
    if (reusesExistingProduct && !selectedExistingProduct) throw new Error('The selected existing stock product could not be found.')
    if (selectedExistingProduct?.supplierId && selectedExistingProduct.supplierId !== supplier.id) throw new Error('Choose an existing product belonging to the selected supplier.')
    const sourceProduct = (item.productId || item.existingProductId)
      ? products.find((entry) => entry.id === (item.productId || item.existingProductId))
      : null
    if (sourceProduct) {
      item.productName ||= sourceProduct.name
      item.code ||= sourceProduct.code
      item.size ||= sourceProduct.size || ''
      item.rackLocation ||= sourceProduct.rackLocation || ''
    }
    let product = item.productType === 'tan' ? null : reusesExistingProduct
      ? selectedExistingProduct
      : item.productId
        ? products.find((entry) => entry.id === item.productId && sameProductDetails(entry))
      : products.find(sameProductDetails)
    if (!product && item.productName) product = products.find(sameProductDetails)
    if (product) {
      item.productId = product.id
      products = products.map((entry) => entry.id === product.id ? {
        ...entry,
        stockQuantity: Number(entry.stockQuantity || 0) + item.quantity,
        averageCost: ((Number(entry.stockQuantity || 0) * Number(entry.averageCost || 0)) + (item.quantity * item.unitCost)) / (Number(entry.stockQuantity || 0) + item.quantity || 1),
        salePrice: item.salePrice,
        ...(item.brandName ? { brandName: item.brandName } : {}),
        ...(item.code ? { article: item.code, articleNumber: item.code } : {}),
        ...(!entry.supplierId ? { supplierId: supplier.id } : {}),
        ...(!reusesExistingProduct && !item.productId ? { batchNumber: purchase.batchNumber, purchaseId: purchase.id, arrivalDate: purchase.date } : {}),
        size: item.size || entry.size || '',
        season: item.season || entry.season || '',
        rackLocation: item.rackLocation || entry.rackLocation,
      } : entry)
      stockMovements = addMovement({ ...database, stockMovements }, { productId: product.id, type: 'purchase', quantity: item.quantity, referenceId: purchase.id, date: purchase.date, note: item.batchNumber })
    } else {
      const article = item.code || makeId('sku')
      const newProduct = record('product', { name: item.productName, code: article, article, articleNumber: article, brandName: item.brandName || '', categoryId: null, size: item.size, season: item.season, stockQuantity: item.quantity, reservedQuantity: 0, defectiveQuantity: 0, averageCost: item.unitCost, salePrice: item.salePrice, supplierId: supplier.id, batchNumber: item.batchNumber, rackLocation: item.rackLocation, active: true, ...(item.productType === 'tan' ? { productType: 'tan', tanType: item.tanType, metersPerTan: item.metersPerTan, buyPricePerMeter: item.buyPricePerMeter, salePricePerMeter: item.salePricePerMeter } : {}) })
      newProduct.purchaseId = purchase.id
      newProduct.arrivalDate = purchase.date
      products.push(newProduct)
      purchaseItems[purchaseItems.indexOf(item)] = { ...item, productId: newProduct.id }
      stockMovements = addMovement({ ...database, stockMovements }, { productId: newProduct.id, type: 'purchase', quantity: item.quantity, referenceId: purchase.id, date: purchase.date, note: item.batchNumber })
    }
  }
  for (const item of purchaseItems) item.productName = item.productName || products.find((product) => product.id === item.productId)?.name || ''
  purchase.items = purchaseItems
  let suppliers = database.suppliers
  if (purchase.due > 0) suppliers = updateBalance(suppliers, supplier.id, purchase.due)
  let next = { ...database, products, suppliers, purchases: [purchase, ...database.purchases], stockMovements }
  if (cash > 0) next = { ...next, payments: addPayment(next, { type: 'supplier-payment', method: 'cash', amount: cash, supplierId: supplier.id, referenceId: purchase.id, date: purchase.date }) }
  if (bank > 0) next = { ...next, payments: addPayment(next, { type: 'supplier-payment', method: 'bank', amount: bank, bankDetails, supplierId: supplier.id, referenceId: purchase.id, date: purchase.date }) }
  if (cheque > 0) next = { ...next, payments: addPayment(next, { type: 'supplier-payment', method: 'cheque', amount: cheque, supplierId: supplier.id, referenceId: purchase.id, date: purchase.date }), cheques: [...chequeEntries.map((entry) => record('cheque', { direction: 'given', partyType: 'supplier', partyId: supplier.id, party: supplier.name, ...entry, referenceId: purchase.id, sourceType: 'purchase', appliedToBalance: true, status: 'Pending' })), ...next.cheques] }
  next = { ...next,     counters: { ...next.counters, supplierReceivings: { ...next.counters?.supplierReceivings, [supplier.id]: supplierBillNumber } }, auditHistory: addAudit(next, 'purchase', purchase.id, `Receive stock ${purchase.batchNumber} recorded`) }
  return { database: next, record: purchase }
}

export function updatePurchase(database, input) {
  const purchase = database.purchases.find((entry) => entry.id === input.purchaseId)
  if (!purchase) throw new Error('Purchase could not be found.')
  if (input.appendStock === true) return appendPurchaseItems(database, purchase, input)
  if (input.expectedPurchaseToken != null && input.expectedPurchaseToken !== purchaseEditToken(purchase)) throw new Error('Delivery changed while you were editing. Close and reopen the editor.')
  for (const item of purchase.items) {
    const product = database.products.find((entry) => entry.id === item.productId)
    if (input.expectedProductTokens && input.expectedProductTokens[item.productId] !== productEditToken(product)) throw new Error('Stock changed while you were editing this delivery. Close and reopen the editor.')
  }
  if (input.supplierId && input.supplierId !== purchase.supplierId) throw new Error('A received purchase cannot be moved to another supplier.')
  if (database.supplierReturns.some((entry) => entry.purchaseId === purchase.id)) throw new Error('This delivery has supplier returns and cannot be edited safely.')
  if (!Array.isArray(input.items) || input.items.length > purchase.items.length) throw new Error('Delivery item lines must match the saved bill.')
  const originalByLine = new Map(purchase.items.map((item, index) => [item.lineId || `legacy-line-${index}`, item]))
  const seenLineIds = new Set()
  const items = input.items.map((submitted) => {
    const lineId = String(submitted.lineId || '')
    const original = originalByLine.get(lineId)
    if (!original || seenLineIds.has(lineId)) throw new Error('Delivery item lines must match the saved bill.')
    seenLineIds.add(lineId)
    const product = database.products.find((entry) => entry.id === original.productId) || database.products.find((entry) =>
      entry.supplierId === purchase.supplierId
      && String(entry.batchNumber || '').toLowerCase() === String(original.batchNumber || purchase.batchNumber || '').toLowerCase()
      && (original.code && entry.code === original.code || original.productName && entry.name === original.productName))
    if (!product) throw new Error('A delivery stock product could not be found.')
    if (submitted.productId && submitted.productId !== product.id) throw new Error('A received item cannot be reassigned to a different stock product.')
    return {
      ...original,
      lineId,
      productId: product.id,
      productName: String(submitted.productName ?? submitted.name ?? original.productName).trim(),
      ...(submitted.brandName != null ? { brandName: String(submitted.brandName).trim() } : {}),
      code: String(submitted.code ?? submitted.articleNumber ?? original.code).trim(),
      size: String(submitted.size ?? original.size ?? '').trim(),
      season: String(submitted.season ?? original.season ?? '').trim(),
      rackLocation: String(submitted.rackLocation ?? submitted.location ?? original.rackLocation ?? '').trim(),
      quantity: positiveQuantity(submitted.quantity),
      unitCost: amountOf(submitted.unitCost ?? submitted.cost ?? original.unitCost),
      salePrice: amountOf(submitted.salePrice ?? original.salePrice),
      ...(original.productType === 'tan' ? {
        productType: 'tan',
        tanType: String(submitted.tanType ?? original.tanType ?? '').trim(),
        tanName: String(submitted.tanName ?? submitted.productName ?? original.tanName ?? '').trim(),
        metersPerTan: Number(submitted.metersPerTan ?? original.metersPerTan),
        buyPricePerMeter: Number(submitted.unitCost ?? submitted.cost ?? original.unitCost) / Number(submitted.metersPerTan ?? original.metersPerTan),
        salePricePerMeter: Number(submitted.salePrice ?? original.salePrice) / Number(submitted.metersPerTan ?? original.metersPerTan),
      } : {}),
      batchNumber: original.batchNumber || purchase.batchNumber,
    }
  })
  for (const item of items) if (item.productType === 'tan') {
    if (!item.tanType || !(item.metersPerTan > 0)) throw new Error('Tan type and a positive length are required.')
    item.productName = item.tanName
  }
  const date = dateOf(input.date ?? input.arrivalDate ?? purchase.date)
  const total = items.reduce((sum, item) => sum + item.quantity * item.unitCost, 0)
  const cash = amountOf(input.payments?.cash ?? purchase.payments?.cash ?? 0)
  const bank = amountOf(input.payments?.bank ?? input.payments?.bankTransfer ?? purchase.payments?.bank ?? 0)
  const cheque = amountOf(input.payments?.cheque ?? purchase.payments?.cheque ?? 0)
  if (cash + bank + cheque > total + 0.005) throw new Error('Combined payments cannot exceed the purchase total.')
  const bankDetails = bank > 0 ? {
    bankName: String(input.bankDetails?.bankName ?? purchase.bankDetails?.bankName ?? '').trim(),
    accountNumber: String(input.bankDetails?.accountNumber ?? purchase.bankDetails?.accountNumber ?? '').trim(),
    amount: bank,
  } : null
  if (bank > 0 && !bankDetails.bankName) throw new Error('Select a bank/account or enter a bank name for the bank payment.')
  const submittedCheques = Array.isArray(input.cheques) ? input.cheques.map((entry) => ({
    number: String(entry.number || '').trim(),
    bank: String(entry.bank || '').trim(),
    amount: amountOf(entry.amount),
    issued: dateOf(entry.issued ?? date),
    expectedClearanceDate: entry.expectedClearanceDate || '',
  })) : purchase.cheques || []
  const chequeEntries = cheque > 0 ? submittedCheques : []
  if (cheque > 0 && !chequeEntries.length) throw new Error('Add at least one cheque for the cheque payment.')
  if (chequeEntries.some((entry) => !entry.number || !entry.bank || !entry.amount)) throw new Error('Each cheque needs a number, bank and positive amount.')
  if (Math.abs(chequeEntries.reduce((sum, entry) => sum + entry.amount, 0) - cheque) > 0.005) throw new Error('Cheque entries must add up to the cheque payment amount.')

  const activeCheques = database.cheques.filter((entry) => entry.sourceType === 'purchase' && entry.referenceId === purchase.id && entry.status !== 'Cancelled')
  const chequeChanged = cheque !== Number(purchase.payments?.cheque || 0)
    || JSON.stringify(chequeEntries) !== JSON.stringify((purchase.cheques || []).map(({ number, bank, amount, issued, expectedClearanceDate }) => ({ number, bank, amount, issued, expectedClearanceDate })))
  if (chequeChanged && activeCheques.some((entry) => entry.status !== 'Pending')) throw new Error('A cleared or resolved supplier cheque cannot be changed while editing a delivery.')

  const oldDue = Number(purchase.due || 0)
  const due = Math.max(0, total - cash - bank - cheque)
  const updatedPurchase = {
    ...purchase,
    padNumber: input.padNumber == null ? purchase.padNumber || '' : String(input.padNumber).trim(),
    date,
    items,
    total,
    payments: { cash, bank, cheque },
    bankDetails,
    cheques: chequeEntries,
    paid: cash + bank + cheque,
    due,
  }
  let products = [...database.products]
  const removedItems = purchase.items.filter((item, index) => !seenLineIds.has(item.lineId || `legacy-line-${index}`))
  for (const original of removedItems) {
    const product = products.find((entry) => entry.id === original.productId) || products.find((entry) =>
      entry.supplierId === purchase.supplierId
      && String(entry.batchNumber || '').toLowerCase() === String(original.batchNumber || purchase.batchNumber || '').toLowerCase()
      && (original.code && entry.code === original.code || original.productName && entry.name === original.productName))
    if (!product) throw new Error('A removed stock product could not be found.')
    const otherPurchase = database.purchases.some((entry) => entry.id !== purchase.id && (entry.items || []).some((item) => item.productId === product.id)) || items.some((item) => item.productId === product.id)
    const otherActivity = (database.stockMovements || []).some((entry) => entry.productId === product.id && !(entry.type === 'purchase' && entry.referenceId === purchase.id))
      || (database.sales || []).some((entry) => (entry.items || []).some((item) => item.productId === product.id))
      || (database.claims || []).some((entry) => entry.productId === product.id)
      || (database.stockAudits || []).some((entry) => (entry.items || []).some((item) => item.productId === product.id))
    const quantity = Number(original.quantity || 0)
    const remaining = Number(product.stockQuantity || 0) - quantity
    if (remaining < Number(product.reservedQuantity || 0)) throw new Error(`Cannot remove ${product.name}: some of this stock has been sold, used or reserved.`)
    const hasOtherStock = remaining > 0 || Number(product.defectiveQuantity || 0) > 0
    if (!otherPurchase && !otherActivity && !hasOtherStock) {
      products = products.filter((entry) => entry.id !== product.id)
    } else {
      const remainingValue = Number(product.stockQuantity || 0) * Number(product.averageCost || 0) - quantity * Number(original.unitCost || 0)
      products = products.map((entry) => entry.id === product.id ? { ...entry, stockQuantity: remaining, averageCost: remaining > 0 ? Math.max(0, remainingValue / remaining) : Number(entry.averageCost || 0) } : entry)
    }
  }
  for (const item of items) {
    const original = originalByLine.get(item.lineId)
    const deltaQuantity = item.quantity - Number(original.quantity || 0)
    const product = products.find((entry) => entry.id === item.productId)
    const stockQuantity = Number(product.stockQuantity || 0) + deltaQuantity
    if (stockQuantity < Number(product.reservedQuantity || 0)) throw new Error(`Cannot reduce ${product.name} below its reserved or already-used stock.`)
    const costDelta = item.quantity * item.unitCost - Number(original.quantity || 0) * Number(original.unitCost || 0)
    const sharedProduct = database.purchases.some((delivery) => delivery.id !== purchase.id && delivery.items.some((line) => line.productId === product.id))
    if (sharedProduct) throw new Error('This legacy stock record is shared by multiple deliveries. Split its batches before editing this delivery.')
    const averageCost = item.unitCost
    products = products.map((entry) => entry.id === product.id ? {
      ...entry,
      name: item.productName || entry.name,
      code: item.code || entry.code,
      article: item.code, articleName: item.code, articleNumber: item.code,
      productName: item.productName, brandName: item.brandName ?? entry.brandName ?? '',
      size: item.size || '',
      season: item.season || '',
      rackLocation: item.rackLocation || '',
      salePrice: item.salePrice,
      ...(item.productType === 'tan' ? { productType: 'tan', tanType: item.tanType, metersPerTan: item.metersPerTan, buyPricePerMeter: item.buyPricePerMeter, salePricePerMeter: item.salePricePerMeter } : {}),
      stockQuantity,
      averageCost,
      arrivalDate: date,
    } : entry)
  }
  const suppliers = updateBalance(database.suppliers, purchase.supplierId, due - oldDue)
  let stockMovements = database.stockMovements.filter((entry) => entry.type !== 'purchase' || entry.referenceId !== purchase.id)
  for (const item of items) stockMovements = addMovement({ ...database, stockMovements }, {
    productId: item.productId,
    type: 'purchase',
    quantity: item.quantity,
    referenceId: purchase.id,
    date,
    note: item.batchNumber || purchase.batchNumber || purchase.id,
  })

  let payments = database.payments.filter((entry) => !(entry.type === 'supplier-payment' && entry.referenceId === purchase.id))
  for (const [method, amount] of [['cash', cash], ['bank', bank], ['cheque', cheque]]) {
    if (amount > 0) payments = addPayment({ ...database, payments }, {
      type: 'supplier-payment',
      method,
      amount,
      ...(method === 'bank' ? { bankDetails } : {}),
      supplierId: purchase.supplierId,
      referenceId: purchase.id,
      date,
    })
  }
  let cheques = database.cheques
  if (chequeChanged) {
    cheques = cheques.filter((entry) => !(entry.sourceType === 'purchase' && entry.referenceId === purchase.id && entry.status === 'Pending'))
    if (cheque > 0) cheques = [
      ...chequeEntries.map((entry) => record('cheque', {
        direction: 'given',
        partyType: 'supplier',
        partyId: purchase.supplierId,
        party: purchase.supplier,
        ...entry,
        referenceId: purchase.id,
        sourceType: 'purchase',
        appliedToBalance: true,
        status: 'Pending',
      })),
      ...cheques,
    ]
  } else if (cheque > 0) {
    cheques = cheques.map((entry) => entry.sourceType === 'purchase' && entry.referenceId === purchase.id && entry.status === 'Pending'
      ? { ...entry, issued: entry.issued || date }
      : entry)
  }
  const next = {
    ...database,
    products,
    suppliers,
    purchases: database.purchases.map((entry) => entry.id === purchase.id ? updatedPurchase : entry),
    payments,
    cheques,
    stockMovements,
    auditHistory: addAudit(database, 'purchase-edit', purchase.id, `Receive stock ${purchase.batchNumber || purchase.id} updated`),
  }
  const changedProductIds = new Set([...items, ...removedItems].map((item) => item.productId).filter(Boolean))
  return { database: next, record: { ...updatedPurchase, updatedProducts: products.filter((product) => changedProductIds.has(product.id)) } }
}

function appendPurchaseItems(database, purchase, input) {
  if (input.supplierId && input.supplierId !== purchase.supplierId) throw new Error('A received purchase cannot be moved to another supplier.')
  if (database.supplierReturns.some((entry) => entry.purchaseId === purchase.id)) throw new Error('This delivery has supplier returns and cannot be edited safely.')
  if (!Array.isArray(input.appendItems) || input.appendItems.length === 0) throw new Error('Add at least one new stock item before saving.')
  const idempotencyKey = String(input.appendIdempotencyKey || '').trim()
  if (!idempotencyKey) throw new Error('A delivery-item submission key is required.')
  const fingerprint = JSON.stringify(input.appendItems.map((item) => ({
    existingProductId: item.existingProductId || null,
    productName: item.productName ?? item.name ?? '',
    code: item.code ?? item.articleNumber ?? '',
    padNumber: item.padNumber ?? '',
    quantity: item.quantity,
    unitCost: item.unitCost ?? item.cost ?? 0,
    salePrice: item.salePrice ?? 0,
    season: item.season || '',
  })))
  const previousOperation = (purchase.appendOperations || []).find((entry) => entry.idempotencyKey === idempotencyKey)
  if (previousOperation) {
    if (previousOperation.fingerprint !== fingerprint) throw new Error('This add-stock submission key was already used for different item details.')
    return { database, record: purchase }
  }
  const supplier = database.suppliers.find((entry) => entry.id === purchase.supplierId)
  if (!supplier) throw new Error('The delivery supplier could not be found.')
  const date = purchase.date || dateOf(input.date)
  const { batchNumber, supplierBillNumber } = nextReceivingBatch(database, supplier, date)
  const items = input.appendItems.map((submitted) => {
    const productName = String(submitted.productName ?? submitted.name ?? submitted.articleNumber ?? submitted.code ?? '').trim()
    const code = String(submitted.code ?? submitted.articleNumber ?? '').trim()
    if (!productName && !submitted.existingProductId) throw new Error('Each added stock item needs an article/design number or an existing product.')
    return {
      lineId: makeId('purchase-line'),
      productId: null,
      existingProductId: submitted.existingProductId || null,
      productName,
      ...(submitted.brandName != null ? { brandName: String(submitted.brandName).trim() } : {}),
      code,
      padNumber: String(submitted.padNumber ?? purchase.padNumber ?? '').trim(),
      batchNumber,
      size: String(submitted.size ?? '').trim(),
      season: String(submitted.season ?? '').trim(),
      rackLocation: String(submitted.rackLocation ?? submitted.location ?? '').trim(),
      quantity: positiveQuantity(submitted.quantity),
      unitCost: amountOf(submitted.unitCost ?? submitted.cost ?? 0),
      salePrice: amountOf(submitted.salePrice ?? 0),
    }
  })
  let products = [...database.products]
  let stockMovements = [...database.stockMovements]
  for (const item of items) {
    let product = null
    if (item.existingProductId) {
      product = products.find((entry) => entry.id === item.existingProductId)
      if (!product) throw new Error('The selected existing stock product could not be found.')
      if (product.supplierId && product.supplierId !== supplier.id) throw new Error('Choose an existing product belonging to the delivery supplier.')
      item.productName ||= product.name
      item.code ||= product.code
      product = record('product', { ...product, id: makeId('product'), name: item.productName, productName: item.productName, code: item.code, article: item.code, articleName: item.code, articleNumber: item.code, batchNumber, purchaseId: purchase.id, arrivalDate: date, stockQuantity: item.quantity, reservedQuantity: 0, defectiveQuantity: 0, averageCost: item.unitCost, salePrice: item.salePrice, season: item.season, active: true })
      item.productId = product.id
      products.push(product)
    } else {
      product = record('product', {
        name: item.productName,
        code: item.code || makeId('sku'),
        categoryId: null,
        size: item.size,
        season: item.season,
        stockQuantity: item.quantity,
        reservedQuantity: 0,
        defectiveQuantity: 0,
        averageCost: item.unitCost,
        salePrice: item.salePrice,
        supplierId: supplier.id,
        batchNumber,
        rackLocation: item.rackLocation,
        active: true,
        purchaseId: purchase.id,
        arrivalDate: date,
      })
      item.productId = product.id
      products.push(product)
    }
    stockMovements = addMovement({ ...database, stockMovements }, {
      productId: item.productId,
      type: 'purchase',
      quantity: item.quantity,
      referenceId: purchase.id,
      date,
      note: item.batchNumber,
    })
  }
  const appendedCost = items.reduce((sum, item) => sum + item.quantity * item.unitCost, 0)
  const total = Number(purchase.total || 0) + appendedCost
  const payments = purchase.payments || { cash: 0, bank: 0, cheque: 0 }
  const paid = Number(purchase.paid ?? (Number(payments.cash || 0) + Number(payments.bank || payments.bankTransfer || 0) + Number(payments.cheque || 0)))
  const due = Math.max(0, total - paid)
  const updatedPurchase = {
    ...purchase,
    items: [...purchase.items, ...items],
    total,
    paid,
    due,
    appendOperations: [...(purchase.appendOperations || []), { idempotencyKey, fingerprint, batchNumber, itemIds: items.map((item) => item.lineId), createdAt: now() }],
  }
  const suppliers = updateBalance(database.suppliers, supplier.id, due - Number(purchase.due || 0))
  const next = {
    ...database,
    products,
    suppliers,
    purchases: database.purchases.map((entry) => entry.id === purchase.id ? updatedPurchase : entry),
    stockMovements,
    counters: {
      ...database.counters,
      supplierReceivings: {
        ...database.counters?.supplierReceivings,
        [supplier.id]: Math.max(Number(database.counters?.supplierReceivings?.[supplier.id] || 0), supplierBillNumber),
      },
    },
    auditHistory: addAudit(database, 'purchase-stock-addition', purchase.id, `Stock added to delivery ${batchNumber}`),
  }
  return { database: next, record: updatedPurchase }
}

export function createAccount(database, accountType, input) {
  const key = accountType === 'customer' ? 'customers' : accountType === 'supplier' ? 'suppliers' : null
  if (!key) throw new Error('Account type must be customer or supplier.')
  const name = String(input.name || '').trim()
  if (!name) throw new Error(`${accountType} name is required.`)
  if (database[key].some((entry) => entry.id !== input.accountId && entry.name.trim().toLowerCase() === name.toLowerCase())) throw new Error(`A ${accountType} with this name already exists.`)
  const supplierCode = accountType === 'supplier' ? String(input.supplierCode || '').trim().toUpperCase() : ''
  if (accountType === 'supplier' && supplierCode && database.suppliers.some((entry) => String(entry.supplierCode || '').trim().toUpperCase() === supplierCode)) throw new Error('A supplier with this code already exists.')
  const openingBalance = Number(input.openingBalance ?? 0)
  if (!Number.isFinite(openingBalance)) throw new Error('Opening balance must be a valid amount.')
  const account = record(accountType, { ...input, name, ...(accountType === 'supplier' ? { supplierCode } : {}), openingBalance, balance: openingBalance, active: true })
  const next = { ...database, [key]: [account, ...database[key]], auditHistory: addAudit(database, accountType, account.id, `${accountType} account created`) }
  return { database: next, record: account }
}

export function createProduct(database, input) {
  const name = String(input.name || '').trim()
  if (!name) throw new Error('Product name is required.')
  const code = String(input.code || '').trim()
  const batchNumber = String(input.batchNumber || '').trim().toLowerCase()
  const size = String(input.size || '').trim().toLowerCase()
  if (database.products.some((entry) => (code && entry.code?.toLowerCase() === code.toLowerCase() || entry.name.toLowerCase() === name.toLowerCase()) && String(entry.batchNumber || '').trim().toLowerCase() === batchNumber && String(entry.size || '').trim().toLowerCase() === size)) throw new Error('This product, batch, and size already exists.')
  const stockQuantity = nonnegativeWholeQuantity(input.stockQuantity ?? 0)
  const product = record('product', { ...input, name, code: code || makeId('sku'), batchNumber: String(input.batchNumber || '').trim(), size: String(input.size || '').trim(), stockQuantity, reservedQuantity: 0, defectiveQuantity: 0, averageCost: amountOf(input.averageCost ?? 0), salePrice: amountOf(input.salePrice ?? 0), active: true })
  const next = { ...database, products: [product, ...database.products], auditHistory: addAudit(database, 'product', product.id, `Product ${product.name} created`) }
  return { database: next, record: product }
}

export function createDefectiveStock(database, input) {
  const quantity = positiveQuantity(input.quantity)
  const reason = String(input.reason || '').trim()
  const date = dateOf(input.date)
  let products = database.products
  let product = input.productId ? database.products.find((entry) => entry.id === input.productId) : null
  if (input.productId && !product) throw new Error('The selected stock product could not be found. Refresh the stock list and try again.')
  if (product?.active === false) throw new Error('The selected stock product is inactive. Refresh the stock list and choose an active suit.')
  if (product && product.productType === 'tan') throw new Error('Choose a suit product for this defective stock entry.')

  if (product) {
    product = { ...product, defectiveQuantity: Number(product.defectiveQuantity || 0) + quantity }
    products = database.products.map((entry) => entry.id === product.id ? product : entry)
  } else {
    const code = String(input.code || makeId('defect-sku')).trim()
    const article = String(input.article || input.articleName || '').trim() || code.toUpperCase()
    const brandName = String(input.brandName || '').trim()
    const name = brandName || 'Unidentified defective suit'
    const batchNumber = String(input.batchNumber || '').trim()
    product = record('product', {
      name, brandName, article, articleName: article, articleNumber: article, code, batchNumber,
      size: String(input.size || '').trim(), productType: 'suit', stockQuantity: 0, reservedQuantity: 0,
      defectiveQuantity: quantity, averageCost: amountOf(input.averageCost ?? 0), salePrice: 0,
      supplierId: '', active: true, defectOnly: true, defectReason: reason,
    })
    products = [product, ...database.products]
  }

  const result = record('defective-stock-adjustment', {
    productId: product.id, productName: product.name, article: product.article || product.code,
    batchNumber: product.batchNumber || '', quantity, reason, date,
  })
  const stockMovements = addMovement(database, {
    productId: product.id, type: 'defective-stock-add', quantity, referenceId: result.id,
    date, note: reason || 'Direct defective stock entry',
  })
  const next = {
    ...database, products, stockMovements,
    auditHistory: addAudit(database, 'defective-stock-add', result.id, `${quantity} defective suit${quantity === 1 ? '' : 's'} recorded for ${product.name}`),
  }
  return { database: next, record: result }
}

export function createTanType(database, input) {
  const name = String(input.name || '').trim()
  if (!name) throw new Error('Tan type is required.')
  const existing = database.tanTypes || []
  const duplicate = existing.find((entry) => entry.name.toLowerCase() === name.toLowerCase())
  if (duplicate) return { database, record: duplicate }
  const tanType = record('tan-type', { name, active: true })
  return { database: { ...database, tanTypes: [tanType, ...existing] }, record: tanType }
}

export function adjustStock(database, input) {
  const product = database.products.find((entry) => entry.id === input.productId)
  if (!product) throw new Error('Product could not be found.')
  const quantity = positiveQuantity(input.quantity)
  const direction = input.direction === 'remove' ? -1 : input.direction === 'add' ? 1 : 0
  if (!direction) throw new Error('Stock adjustment must add or remove stock.')
  const current = Number(product.stockQuantity || 0)
  if (direction < 0 && current - quantity < Number(product.reservedQuantity || 0)) throw new Error('Stock cannot be reduced below the amount reserved for held orders.')
  const result = record('adjustment', { productId: product.id, quantity: direction * quantity, reason: input.reason || '', date: dateOf(input.date) })
  const products = database.products.map((entry) => entry.id === product.id ? { ...entry, stockQuantity: current + direction * quantity } : entry)
  const stockMovements = addMovement(database, { productId: product.id, type: 'adjustment', quantity: result.quantity, referenceId: result.id, date: result.date, note: result.reason })
  const next = { ...database, products, stockMovements, auditHistory: addAudit(database, 'stock-adjustment', result.id, `Stock ${direction > 0 ? 'increased' : 'decreased'} for ${product.name}`) }
  return { database: next, record: result }
}

export function recordStockCountAudit(database, input) {
  const date = dateOf(input.date)
  const period = input.period === 'weekly' ? 'weekly' : 'monthly'
  const periodKey = period === 'monthly' ? date.slice(0, 7) : date
  if (!Array.isArray(input.items)) throw new Error('Review every stock item before saving the audit.')
  const submitted = new Map()
  for (const item of input.items) {
    if (!item?.productId || submitted.has(item.productId)) throw new Error('Each stock item must be included once in the audit.')
    submitted.set(item.productId, item.countedAvailable)
  }
  if (submitted.size !== database.products.length || database.products.some((product) => !submitted.has(product.id))) {
    throw new Error('Review every stock item before saving the audit.')
  }

  let working = database
  const items = []
  for (const product of database.products) {
    const countedAvailable = nonnegativeWholeQuantity(submitted.get(product.id))
    const reserved = Number(product.reservedQuantity || 0)
    const currentAvailable = Number(product.stockQuantity || 0) - reserved
    const difference = countedAvailable - currentAvailable
    if (difference) {
      working = adjustStock(working, {
        productId: product.id,
        direction: difference > 0 ? 'add' : 'remove',
        quantity: Math.abs(difference),
        date,
        reason: `Stock audit ${period} count correction`,
      }).database
    }
    items.push({
      productId: product.id,
      articleName: product.article || product.code || '',
      brandName: product.name,
      supplierId: product.supplierId || '',
      batchNumber: product.batchNumber || '',
      currentAvailable,
      countedAvailable,
      difference,
      costPerSuit: Number(product.averageCost || 0),
    })
  }
  const audit = record('stock-audit', { period, periodKey, date, items })
  const stockAudits = [...(working.stockAudits || []), audit]
  const next = { ...working, stockAudits, auditHistory: addAudit(working, 'stock-audit', audit.id, `${period} stock audit completed for ${date}`) }
  return { database: next, record: audit }
}

export function saveDailyRecord(database, input, actor = null) {
  const date = dateOf(input.date)
  if (!['opening', 'closing'].includes(input.type)) throw new Error('Daily record type must be opening or closing.')
  const type = input.type
  const branchId = normalizeBranchId(input.branchId)
  if (type === 'closing' && !database.dailyClosings.some((entry) => entry.date === date && entry.type === 'opening' && recordMatchesBranch(entry, branchId))) {
    throw new Error('Save the daily opening before recording the daily closing.')
  }
  const [year, month, day] = date.split('-').map(Number)
  const isMonthEnd = Number.isInteger(day) && day === new Date(Date.UTC(year, month, 0)).getUTCDate()
  const monthlyAudit = [...(database.stockAudits || [])].reverse().find((audit) => audit.period === 'monthly' && audit.periodKey === date.slice(0, 7) && String(audit.date || '').slice(0, 7) === date.slice(0, 7))
  const auditedCounts = new Map((monthlyAudit?.items || []).map((item) => [item.productId, Number(item.countedAvailable)]))
  const stockAuditIsCurrent = Boolean(monthlyAudit)
    && auditedCounts.size === database.products.length
    && database.products.every((product) => auditedCounts.get(product.id) === Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0))
  if (type === 'closing' && isMonthEnd && !stockAuditIsCurrent) {
    throw new Error('Complete the monthly stock audit before saving this month-end closing.')
  }
  const amount = amountOf(input.amount)
  const existing = database.dailyClosings.find((entry) => entry.date === date && entry.type === type && recordMatchesBranch(entry, branchId))
  if (type === 'opening' && existing && actor && actor.role !== 'admin' && actor.permissions?.admin !== true) {
    const error = new Error('Only an administrator can edit a saved daily opening.')
    error.status = 403
    throw error
  }
  const counted = input.counted == null ? existing?.counted ?? null : amountOf(input.counted)
  const changed = Boolean(existing && (Number(existing.amount) !== amount || Number(existing.counted ?? existing.amount) !== Number(counted ?? amount) || String(existing.note || '') !== String(input.note || '')))
  if (existing?.finalized && changed && !String(input.correctionReason || '').trim()) throw new Error('Enter a correction reason to update a finalized daily record.')
  const correction = changed && existing?.finalized ? {
    date: now(),
    userId: String(actor?._id || ''),
    userName: actor?.name || '',
    reason: String(input.correctionReason).trim(),
    previous: { amount: existing.amount, counted: existing.counted, note: existing.note || '' },
    updated: { amount, counted, note: input.note || '' },
  } : null
  const dailyRecord = existing
    ? { ...existing, amount, counted, note: input.note || '', updatedAt: now(), updatedById: String(actor?._id || ''), updatedByName: actor?.name || '', ...(correction ? { correctionHistory: [...(existing.correctionHistory || []), correction] } : {}) }
    : record('daily', { date, branchId, type, amount, counted, note: input.note || '', ...(type === 'closing' && actor ? { finalized: true, closedAt: now(), closedById: String(actor._id), closedByName: actor.name || '' } : {}) })
  const dailyClosings = existing ? database.dailyClosings.map((entry) => entry.id === existing.id ? dailyRecord : entry) : [dailyRecord, ...database.dailyClosings]
  const description = correction ? `Daily ${type} corrected for ${date}: ${correction.reason}` : `Daily ${type} saved for ${date}`
  const next = { ...database, dailyClosings, auditHistory: addAudit(database, correction ? `daily-${type}-corrected` : `daily-${type}`, dailyRecord.id, description) }
  return { database: next, record: dailyRecord }
}

export function deleteDailyRecord(database, recordId) {
  const existing = database.dailyClosings.find((entry) => entry.id === recordId)
  if (!existing) throw new Error('Daily record could not be found.')
  if (existing.finalized) throw new Error('A finalized daily closing cannot be deleted. Record a correction with an audit reason instead.')
  if (existing.type === 'opening' && database.dailyClosings.some((entry) => entry.date === existing.date && entry.type === 'closing' && recordMatchesBranch(entry, existing.branchId))) {
    throw new Error('Delete the daily closing before deleting its opening.')
  }
  const next = {
    ...database,
    dailyClosings: database.dailyClosings.filter((entry) => entry.id !== recordId),
    auditHistory: addAudit(database, 'daily-record-deleted', existing.id, `Daily ${existing.type} deleted for ${existing.date}`),
  }
  return { database: next, record: existing }
}

export function saveSettings(database, settings) {
  if (settings.language != null && !['en', 'ur'].includes(settings.language)) throw new Error('Language must be English or Urdu.')
  const shopName = String(settings.shopName || '').trim()
  if (!shopName) throw new Error('Shop name is required.')
  const stockThreshold = Number(settings.stockThreshold)
  if (!Number.isInteger(stockThreshold) || stockThreshold < 0) throw new Error('Low-stock threshold must be a non-negative whole number.')
  const nextSettings = { ...database.settings, ...settings, shopName, stockThreshold: String(stockThreshold), receiptFooter: String(settings.receiptFooter || '').trim() }
  const next = { ...database, settings: nextSettings, auditHistory: addAudit(database, 'settings', 'shop', 'Shop settings updated') }
  return { database: next, record: nextSettings }
}

export function createClaim(database, input) {
  const quantity = positiveQuantity(input.quantity)
  if (!input.description?.trim() && !input.reason?.trim()) throw new Error('Enter a reason or description for the claim.')
  let alreadyDefective = 0
  if (input.productId) {
    const product = database.products.find((entry) => entry.id === input.productId)
    if (!product) throw new Error('The claimed product could not be found.')
    const pendingClaimQuantity = database.claims.filter((claim) => claim.productId === input.productId && claim.status === 'Pending').reduce((sum, claim) => sum + Number(claim.quantity || 0), 0)
    alreadyDefective = Math.min(quantity, Math.max(0, Number(product.defectiveQuantity || 0) - pendingClaimQuantity))
    const toQuarantine = quantity - alreadyDefective
    if (Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0) < toQuarantine) throw new Error('Claim quantity exceeds available and defective stock.')
  }
  if (input.supplierId && !database.suppliers.some((supplier) => supplier.id === input.supplierId)) throw new Error('The claim supplier could not be found.')
  const claimedProduct = database.products.find((entry) => entry.id === input.productId)
  const claim = record('claim', { ...input, amount: quantity * Number(claimedProduct?.averageCost || 0), description: String(input.description || input.reason).trim(), quantity, date: dateOf(input.date), status: 'Pending' })
  let products = database.products
  let stockMovements = database.stockMovements
  if (claim.productId) {
    const toQuarantine = quantity - alreadyDefective
    products = products.map((entry) => entry.id === claim.productId ? { ...entry, stockQuantity: Number(entry.stockQuantity || 0) - toQuarantine, defectiveQuantity: Number(entry.defectiveQuantity || 0) + toQuarantine } : entry)
    stockMovements = addMovement(database, { productId: claim.productId, type: 'defect-claim', quantity: -quantity, referenceId: claim.id, date: claim.date, note: claim.description })
  }
  const next = { ...database, products, stockMovements, claims: [claim, ...database.claims], auditHistory: addAudit(database, 'claim', claim.id, 'Defect or claim recorded') }
  return { database: next, record: claim }
}

export function updateClaimStatus(database, claimId, status, resolution = '') {
  if (!['Approved', 'Rejected', 'Resolved', 'Replacement'].includes(status)) throw new Error('Choose an approved, rejected, resolved, or replacement status.')
  const claim = database.claims.find((entry) => entry.id === claimId)
  if (!claim) throw new Error('Claim could not be found.')
  if (claim.status === status) return { database, record: claim }
  if (claim.status !== 'Pending' && claim.status !== status) throw new Error('Only pending claims can change status.')
  const updated = { ...claim, status, resolution, updatedAt: now(), financialStatus: status === 'Rejected' ? 'rejected' : status === 'Approved' || status === 'Replacement' ? 'credited' : claim.financialStatus || 'pending', physicalStatus: status === 'Replacement' ? 'replaced' : status === 'Rejected' ? 'rejected' : status === 'Approved' ? 'dispatched' : claim.physicalStatus || 'quarantine' }
  const suppliers = (status === 'Approved' || status === 'Replacement') && claim.supplierId ? updateBalance(database.suppliers, claim.supplierId, -Number(claim.amount || 0)) : database.suppliers
  let products = database.products
  let stockMovements = database.stockMovements
  if ((status === 'Approved' || status === 'Replacement') && claim.productId && !claim.inventoryManagedBySource) {
    products = products.map((product) => product.id === claim.productId ? {
      ...product,
      defectiveQuantity: Math.max(0, Number(product.defectiveQuantity || 0) - claim.quantity),
      stockQuantity: status === 'Replacement' ? Number(product.stockQuantity || 0) + claim.quantity : Number(product.stockQuantity || 0),
    } : product)
    stockMovements = addMovement(database, { productId: claim.productId, type: status === 'Replacement' ? 'claim-replacement' : 'approved-claim', quantity: status === 'Replacement' ? claim.quantity : -claim.quantity, referenceId: claim.id, date: dateOf(), note: claim.description })
  }
  const next = { ...database, products, stockMovements, suppliers, claims: database.claims.map((entry) => entry.id === claimId ? updated : entry), auditHistory: addAudit(database, 'claim-status', claimId, `Claim marked ${status.toLowerCase()}`) }
  return { database: next, record: updated }
}

export function runDatabaseCommand(database, command, input = {}, context = {}) {
  const branchId = normalizeBranchId(context.branchId || context.actor?.branchId || database.business?.branchId)
  const businessDate = context.businessDate || businessDateString()
  switch (command) {
    case 'create-sale': {
      if (input.idempotencyKey && database.sales.some((sale) => sale.idempotencyKey === String(input.idempotencyKey).trim())) return createSale(database, input)
      const backdate = saleBackdate(input, businessDate)
      if (!backdate) assertSaleDayOpen(database, { date: businessDate, branchId })
      return createSale(database, { ...input, date: backdate || businessDate, branchId }, { actor: context.actor })
    }
    case 'receive-purchase': return receivePurchase(database, input)
    case 'create-purchase-order': return createPurchaseOrder(database, input)
    case 'receive-purchase-order': return receivePurchaseOrder(database, input)
    case 'update-purchase-order': return updatePurchaseOrder(database, input)
    case 'cancel-purchase-order': return cancelPurchaseOrder(database, input)
    case 'create-tan-type': return createTanType(database, input)
    case 'update-purchase': return updatePurchase(database, input)
    case 'customer-return': return processCustomerReturn(database, input)
    case 'supplier-return': return processSupplierReturn(database, input)
    case 'account-payment': return recordAccountPayment(database, input)
    case 'update-payment-promises': return updatePaymentPromises(database, input)
    case 'customer-balance-adjustment': return recordCustomerBalanceAdjustment(database, input)
    case 'expense': return recordExpense(database, input)
    case 'update-expense': return updateExpense(database, input)
    case 'cheque-status': return updateChequeStatus(database, input.chequeId, input.status, { ...input, actor: context.actor })
    case 'replace-cheque': return replaceCheque(database, input, context.actor)
    case 'settle-and-replace-cheque': return settleAndReplaceCheque(database, input, context.actor)
    case 'cheque-details': return updateChequeDetails(database, input, context.actor)
    case 'delete-cheque': return deletePendingCheque(database, input.chequeId, context.actor)
    case 'delete-sale': return deleteSale(database, input.saleId)
    case 'hold-order': return recordHeldOrder(database, input)
    case 'release-held-order': return releaseHeldOrder(database, input.heldId, 'resumed')
    case 'discard-held-order': return releaseHeldOrder(database, input.heldId, 'discarded')
    case 'create-customer': return createAccount(database, 'customer', input)
    case 'create-supplier': return createAccount(database, 'supplier', input)
    case 'delete-supplier': return deleteSupplier(database, input.supplierId)
    case 'delete-customer': return deleteCustomer(database, input.customerId, input)
    case 'create-product': return createProduct(database, input)
    case 'create-defective-stock': return createDefectiveStock(database, input)
    case 'adjust-stock': return adjustStock(database, input)
    case 'stock-audit': return recordStockCountAudit(database, input)
    case 'daily-record': return saveDailyRecord(database, { ...input, branchId }, context.actor)
    case 'delete-daily-record': return deleteDailyRecord(database, input.recordId)
    case 'create-bank-account': return createBankAccount(database, input, context.actor)
    case 'update-bank-account': return updateBankAccount(database, input, context.actor)
    case 'bank-transaction': return recordBankTransaction(database, input, context.actor)
    case 'save-bank-balances': return saveBankBalances(database, input, context.actor)
    case 'save-settings': return saveSettings(database, input)
    case 'create-claim': return createClaim(database, input)
    case 'claim-status': return updateClaimStatus(database, input.claimId, input.status, input.resolution)
    case 'claim-update': return updateClaimDetails(database, input)
    case 'create-cheque': return createManualCheque(database, input, context.actor)
    case 'partial-deliver-held-order': {
      assertSaleDayOpen(database, { date: businessDate, branchId })
      return partialDeliverHeldOrder(database, { ...input, date: businessDate, branchId })
    }
    case 'complete-held-order': {
      assertSaleDayOpen(database, { date: businessDate, branchId })
      return completeHeldOrder(database, { ...input, date: businessDate, branchId })
    }
    case 'finance': return recordFinanceEntry(database, input)
    case 'bulk-recovery': return bulkAccountRecovery(database, input)
    case 'create-installment': return createInstallmentPlan(database, input)
    case 'installment-payment': return receiveInstallmentPayment(database, input)
    case 'update-product': return updateProductDetails(database, input)
    case 'update-account': return updateAccountDetails(database, input)
    case 'update-sale-receipt': return updateSaleReceiptDetails(database, input)
    case 'update-sale-bill': return updateSaleBill(database, input)
    case 'restore-backup': return { database: validateBackup(input.backup || input), record: { restored: true } }
    default: throw new Error(`Unknown database command: ${command}`)
  }
}

export function processCustomerReturn(database, input) {
  const sale = database.sales.find((entry) => entry.id === input.saleId)
  if (!sale) throw new Error('Choose the original sale for this return.')
  const originalItem = input.lineId ? sale.items.find((item) => item.lineId === input.lineId) : sale.items.find((item) => item.productId === input.productId || item.code === input.code || item.name.toLowerCase() === String(input.code || input.name || '').toLowerCase())
  if (!originalItem) throw new Error('That item is not on the selected sale.')
  const quantity = positiveQuantity(input.quantity)
  const returnKey = originalItem.lineId || originalItem.productId
  const alreadyReturned = database.returns.filter((entry) => entry.saleId === sale.id && (entry.lineId || entry.productId) === returnKey).reduce((sum, entry) => sum + entry.quantity, 0)
  const soldQuantity = originalItem.lineId ? originalItem.quantity : sale.items.filter((item) => item.productId === originalItem.productId).reduce((sum, item) => sum + item.quantity, 0)
  if (alreadyReturned + quantity > soldQuantity) throw new Error('Return quantity exceeds the amount sold and not yet returned.')
  if (input.refundType && !['cash', 'khata'].includes(input.refundType)) throw new Error('Refund type must be cash or khata.')
  if (input.condition && !['sellable', 'Sellable stock', 'damaged', 'defective', 'Damaged / Defective'].includes(input.condition)) throw new Error('Choose a valid return condition.')
  if (originalItem.isReturn) throw new Error('A return line cannot itself be returned.')
  const amount = returnRefundAmount(sale, originalItem, quantity, alreadyReturned)
  const condition = input.condition || 'sellable'
  const result = record('return', { saleId: sale.id, saleNumber: sale.number, customerId: sale.customerId, productId: originalItem.productId, lineId: originalItem.lineId, code: originalItem.code, itemName: originalItem.name, productType: originalItem.productType || 'suit', tanType: originalItem.tanType || '', batchNumber: originalItem.batchNumber || '', metersPerTan: originalItem.metersPerTan, quantity, unitPrice: originalItem.unitPrice, unitCostAtSale: Number(originalItem.unitCostAtSale || 0), amount, condition, refundType: input.refundType || 'khata', date: sale.date || dateOf(input.date) })
  let products = database.products
  let stockMovements = database.stockMovements
  if (condition === 'sellable' || condition === 'Sellable stock') {
    products = products.map((product) => product.id === originalItem.productId ? { ...product, stockQuantity: Number(product.stockQuantity || 0) + quantity } : product)
    stockMovements = addMovement({ ...database, stockMovements }, { productId: originalItem.productId, type: 'customer-return', quantity, referenceId: result.id, date: result.date, note: sale.number })
  } else {
    products = products.map((product) => product.id === originalItem.productId ? { ...product, defectiveQuantity: Number(product.defectiveQuantity || 0) + quantity } : product)
    stockMovements = addMovement({ ...database, stockMovements }, { productId: originalItem.productId, type: 'customer-return-defective', quantity, referenceId: result.id, date: result.date, note: sale.number })
  }
  const customers = sale.customerId && result.refundType === 'khata' ? updateBalance(database.customers, sale.customerId, -amount) : database.customers
  let next = { ...database, products, customers, returns: [result, ...database.returns], stockMovements }
  if (result.refundType === 'cash') next = { ...next, payments: addPayment(next, { type: 'customer-refund', method: 'cash', amount, customerId: sale.customerId, referenceId: result.id, date: result.date }) }
  next = { ...next, auditHistory: addAudit(next, 'customer-return', result.id, `Return linked to ${sale.number || sale.id}`) }
  return { database: next, record: result }
}

export function processSupplierReturn(database, input) {
  if (Array.isArray(input.items)) {
    if (!input.items.length) throw new Error('Select at least one item for the supplier return.')
    const returnNumber = nextDocumentNumber(database, 'supplierReturns', 'SRET')
    let nextDatabase = database
    const items = []
    for (const item of input.items) {
      const result = processSupplierReturnLine(nextDatabase, { ...input, ...item, reason: input.reason || item.reason || '' }, returnNumber)
      nextDatabase = result.database
      items.push(result.record)
    }
    const totalAmount = items.reduce((sum, item) => sum + Number(item.amount || 0), 0)
    const summary = { id: items[0].id, returnNumber, supplierId: items[0].supplierId, itemName: `${items.length} items`, quantity: items.reduce((sum, item) => sum + Number(item.quantity || 0), 0), totalAmount, amount: totalAmount, date: items[0].date, reason: input.reason || '', items }
    return { database: { ...nextDatabase, counters: { ...nextDatabase.counters, supplierReturns: Number(database.counters?.supplierReturns || 0) + 1 } }, record: summary }
  }
  const returnNumber = nextDocumentNumber(database, 'supplierReturns', 'SRET')
  const result = processSupplierReturnLine(database, input, returnNumber)
  return { database: { ...result.database, counters: { ...result.database.counters, supplierReturns: Number(database.counters?.supplierReturns || 0) + 1 } }, record: result.record }
}

function processSupplierReturnLine(database, input, returnNumber) {
  const purchase = database.purchases.find((entry) => entry.id === input.purchaseId)
  if (!purchase) throw new Error('Choose the original purchase for this supplier return.')
  const originalItem = input.purchaseItemId ? purchase.items.find((item) => item.lineId === input.purchaseItemId) : purchase.items.find((item) => item.productId === input.productId || item.code === input.code)
  if (!originalItem) throw new Error('That item is not on the selected purchase.')
  const quantity = positiveQuantity(input.quantity)
  const returnKey = originalItem.lineId || originalItem.productId
  const alreadyReturned = database.supplierReturns.filter((entry) => entry.purchaseId === purchase.id && (entry.purchaseItemId || entry.productId) === returnKey).reduce((sum, entry) => sum + entry.quantity, 0)
  const receivedQuantity = originalItem.lineId ? originalItem.quantity : purchase.items.filter((item) => item.productId === originalItem.productId).reduce((sum, item) => sum + item.quantity, 0)
  if (alreadyReturned + quantity > receivedQuantity) throw new Error('Return quantity exceeds the amount received and not yet returned.')
  const product = database.products.find((entry) => entry.id === originalItem.productId)
  if (!product || Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0) < quantity) throw new Error('There is not enough unreserved stock to return this item.')
  const result = record('supplier-return', { returnNumber, purchaseId: purchase.id, purchaseItemId: originalItem.lineId, supplierId: purchase.supplierId, productId: product.id, code: originalItem.code, itemName: originalItem.productName, productType: originalItem.productType || 'suit', tanType: originalItem.tanType || '', batchNumber: originalItem.batchNumber || purchase.batchNumber || '', metersPerTan: originalItem.metersPerTan, buyPricePerMeter: originalItem.buyPricePerMeter, salePricePerMeter: originalItem.salePricePerMeter, quantity, amount: quantity * originalItem.unitCost, date: dateOf(input.date), reason: input.reason || '' })
  const products = database.products.map((entry) => entry.id === product.id ? { ...entry, stockQuantity: Number(entry.stockQuantity) - quantity } : entry)
  const suppliers = updateBalance(database.suppliers, purchase.supplierId, -result.amount)
  result.batchNumber = receivingLabel(purchase)
  const stockMovements = addMovement(database, { productId: product.id, type: 'supplier-return', quantity: -quantity, referenceId: result.id, date: result.date, note: `${result.batchNumber}${input.reason ? ` · ${input.reason}` : ''}` })
  const next = { ...database, products, suppliers, supplierReturns: [result, ...database.supplierReturns], stockMovements, auditHistory: addAudit(database, 'supplier-return', result.id, `Return linked to receiving ${result.batchNumber}`) }
  return { database: next, record: result }
}

export function recordAccountPayment(database, input) {
  const isCustomer = input.accountType === 'customer'
  if (!isCustomer && input.accountType !== 'supplier') throw new Error('Account type must be customer or supplier.')
  const accountRows = isCustomer ? database.customers : database.suppliers
  const account = accountRows.find((entry) => entry.id === input.accountId)
  if (!account) throw new Error(`The ${input.accountType} account could not be found.`)
  const method = input.method || 'cash'
  if (!['cash', 'bank', 'cheque', 'split'].includes(method)) throw new Error('Payment method must be cash, bank, cheque, or split.')
  const split = method === 'split'
  const splitPayments = split ? input.payments || {} : {}
  const cash = split ? amountOf(splitPayments.cash) : method === 'cash' ? amountOf(input.amount) : 0
  const bank = split ? amountOf(splitPayments.bank) : method === 'bank' ? amountOf(input.amount) : 0
  const chequeAmount = split ? amountOf(splitPayments.cheque) : method === 'cheque' ? amountOf(input.amount) : 0
  const amount = split ? cash + bank + chequeAmount : amountOf(input.amount)
  if (!amount) throw new Error('Payment amount must be greater than zero.')
  const submittedCheques = chequeAmount > 0 ? (Array.isArray(input.cheques) ? input.cheques : input.cheque ? [input.cheque] : []) : []
  const chequeEntries = chequeAmount > 0 ? submittedCheques.map((entry) => ({
    number: String(entry.number || entry.chequeNumber || '').trim(),
    bank: String(entry.bank || entry.bankName || '').trim(),
    amount: amountOf(entry.amount ?? (submittedCheques.length === 1 ? chequeAmount : 0)),
    issued: dateOf(entry.issued || entry.chequeDate || input.date),
    expectedClearanceDate: entry.expectedClearanceDate || entry.dueDate ? dateOf(entry.expectedClearanceDate || entry.dueDate) : '',
  })) : []
  if (chequeAmount > 0 && !chequeEntries.length) throw new Error('Add at least one cheque for this payment.')
  if (chequeEntries.some((entry) => !entry.number || !entry.bank || entry.amount <= 0)) throw new Error('Each cheque needs a number, bank and positive amount.')
  if (chequeAmount > 0 && Math.abs(chequeEntries.reduce((sum, entry) => sum + entry.amount, 0) - chequeAmount) > 0.005) throw new Error('Cheque amounts must add up to the cheque part of this payment.')
  if (new Set(chequeEntries.map((entry) => `${entry.bank.toLowerCase()}|${entry.number.toLowerCase()}`)).size !== chequeEntries.length) throw new Error('Cheque numbers must be unique within this payment.')
  const immediateAmount = split ? cash + bank : method === 'cheque' ? 0 : amount
  if (isCustomer && immediateAmount > Math.max(0, Number(account.balance || 0)) + 0.005) throw new Error('Recovery cannot exceed the customer outstanding balance.')
  if (bank > 0 && !String(input.bankDetails?.bankName || '').trim()) throw new Error('Choose a bank or enter bank details for this payment.')
  const bankAccount = bank > 0 && input.bankDetails?.bankAccountId ? (database.bankAccounts || []).find((entry) => entry.id === input.bankDetails.bankAccountId && entry.active !== false) : null
  if (bank > 0 && input.bankDetails?.bankAccountId && !bankAccount) throw new Error('Choose an active bank account for this payment.')
  const idempotencyKey = String(input.idempotencyKey || '').trim()
  if (idempotencyKey) {
    const duplicate = database.payments.find((entry) => entry.idempotencyKey === idempotencyKey)
    if (duplicate) return { database, record: duplicate }
  }
  const date = dateOf(input.date)
  const bankDetails = bank > 0 ? { bankName: String(input.bankDetails.bankName).trim(), accountNumber: String(input.bankDetails.accountNumber || '').trim(), ...(bankAccount ? { bankAccountId: bankAccount.id } : {}) } : null
  const payment = record('payment', { type: isCustomer ? 'customer-payment' : 'supplier-payment', accountType: input.accountType, method, amount, ...(bankDetails ? { bankDetails } : {}), ...(idempotencyKey ? { idempotencyKey } : {}), customerId: isCustomer ? account.id : undefined, supplierId: isCustomer ? undefined : account.id, referenceId: input.referenceId || '', date, note: input.note || '', ...(split ? { payments: { cash, bank, cheque: chequeAmount } } : {}) })
  const rows = immediateAmount > 0 ? updateBalance(accountRows, account.id, -immediateAmount) : accountRows
  const componentPayments = split ? [
    ...(cash > 0 ? [record('payment', { type: payment.type, method: 'cash', amount: cash, customerId: isCustomer ? account.id : undefined, supplierId: isCustomer ? undefined : account.id, referenceId: payment.id, date, note: input.note || '' })] : []),
    ...(bank > 0 ? [record('payment', { type: payment.type, method: 'bank', amount: bank, customerId: isCustomer ? account.id : undefined, supplierId: isCustomer ? undefined : account.id, referenceId: payment.id, date, note: input.note || '', bankDetails })] : []),
  ] : []
  const paymentRows = split ? [...componentPayments, ...database.payments] : method === 'cheque' ? database.payments : [payment, ...database.payments]
  let next = { ...database, [isCustomer ? 'customers' : 'suppliers']: rows, payments: paymentRows }
  if (bank > 0 && bankAccount && isCustomer) {
    const bankTransaction = record('bank-transaction', { type: 'deposit', accountId: bankAccount.id, destinationAccountId: '', source: 'bank', destination: 'bank', amount: bank, date, reference: payment.id, note: `Customer recovery from ${account.name}`, sourceType: 'customer-recovery' })
    next = { ...next, bankTransactions: [bankTransaction, ...(database.bankTransactions || [])] }
  }
  if (chequeAmount > 0) next = { ...next, cheques: [...chequeEntries.map((entry) => record('cheque', { direction: isCustomer ? 'received' : 'given', partyType: input.accountType, partyId: account.id, party: account.name, ...entry, note: input.note || '', referenceId: payment.id, status: 'Pending' })), ...next.cheques] }
  next = { ...next, auditHistory: addAudit(next, payment.type, payment.id, `${input.accountType} payment recorded`) }
  return { database: next, record: payment }
}

export function updatePaymentPromises(database, input) {
  const sale = database.sales.find((entry) => entry.id === input.saleId)
  if (!sale) throw new Error('The sale linked to this promise could not be found.')
  if (!sale.customerId) throw new Error('Payment promises need a saved customer account.')
  const customer = database.customers.find((entry) => entry.id === sale.customerId && entry.active !== false)
  if (!customer) throw new Error('The customer account linked to this sale is no longer active.')
  if (!Array.isArray(input.paymentPromises)) throw new Error('Payment promises must be sent as a list.')

  const existing = new Map((sale.paymentPromises || []).map((promise) => [promise.id, promise]))
  const states = paymentPromiseStates(database)
  const stateById = new Map(states.map((promise) => [promise.id, promise]))
  const requested = input.paymentPromises.map((row, index) => {
    const id = row.id ? String(row.id) : makeId('promise')
    if (row.id && !existing.has(id)) throw new Error('A payment promise does not belong to this sale.')
    const dueDate = String(row.dueDate || '').trim()
    const remaining = Number(row.amount)
    const parsedDate = new Date(`${dueDate}T00:00:00Z`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== dueDate) throw new Error(`Promise ${index + 1}: enter a valid due date.`)
    if (!Number.isFinite(remaining) || remaining < 0 || (!row.id && remaining <= 0)) throw new Error(`Promise ${index + 1}: enter a valid remaining amount.`)
    const old = existing.get(id)
    const paid = old ? Math.max(0, Number(old.amount || 0) - Number(stateById.get(id)?.remaining ?? old.amount ?? 0)) : 0
    return { ...(old || {}), id, customerId: sale.customerId, dueDate, amount: money(paid + remaining), status: old?.status === 'cancelled' ? 'cancelled' : 'scheduled' }
  })

  const otherPromisesDue = states
    .filter((promise) => promise.customerId === customer.id && promise.saleId !== sale.id && promise.status === 'scheduled')
    .reduce((sum, promise) => sum + Number(promise.remaining || 0), 0)
  const requestedDue = requested.reduce((sum, promise) => {
    if (promise.status === 'cancelled') return sum
    const old = existing.get(promise.id)
    const paid = old ? Math.max(0, Number(old.amount || 0) - Number(stateById.get(promise.id)?.remaining ?? old.amount ?? 0)) : 0
    return sum + Math.max(0, Number(promise.amount || 0) - paid)
  }, 0)
  if (otherPromisesDue + requestedDue > Math.max(0, Number(customer.balance || 0)) + 0.005) throw new Error('Payment promises cannot exceed the customer’s current outstanding balance.')

  const updatedSale = { ...sale, paymentPromises: requested }
  const next = {
    ...database,
    sales: database.sales.map((entry) => entry.id === sale.id ? updatedSale : entry),
    auditHistory: addAudit(database, 'payment-promise-update', sale.id, `Payment promises updated for sale ${sale.number || sale.id}`),
  }
  return { database: next, record: updatedSale }
}

export function recordCustomerBalanceAdjustment(database, input) {
  const customer = database.customers.find((entry) => entry.id === input.customerId)
  if (!customer || customer.active === false) throw new Error('Choose an active saved customer.')
  const amount = money(Number(input.amount))
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Adjustment amount must be greater than zero.')
  const direction = input.direction === 'credit' ? 'credit' : input.direction === 'debit' ? 'debit' : ''
  if (!direction) throw new Error('Choose whether this adjustment adds to or reduces the amount due.')
  const reason = String(input.reason || '').trim()
  if (!reason) throw new Error('Enter a reason for this balance adjustment.')
  const date = dateOf(input.date)
  const idempotencyKey = String(input.idempotencyKey || '').trim()
  const fingerprint = JSON.stringify({ customerId: customer.id, amount, direction, reason, date })
  if (idempotencyKey) {
    const previous = (database.accountAdjustments || []).find((entry) => entry.idempotencyKey === idempotencyKey)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('This adjustment submission key was already used for different details.')
      return { database, record: previous }
    }
  }
  const adjustment = record('account-adjustment', {
    accountType: 'customer', customerId: customer.id, amount, direction, reason, date,
    ...(idempotencyKey ? { idempotencyKey, fingerprint } : {}),
  })
  const customers = updateBalance(database.customers, customer.id, direction === 'debit' ? amount : -amount)
  const next = {
    ...database,
    customers,
    accountAdjustments: [adjustment, ...(database.accountAdjustments || [])],
    auditHistory: addAudit(database, 'customer-balance-adjustment', adjustment.id, `Balance ${direction === 'debit' ? 'increased' : 'reduced'} for ${customer.name}: ${reason}`),
  }
  return { database: next, record: adjustment }
}

export function recordExpense(database, input) {
  const amount = amountOf(input.amount)
  if (amount <= 0) throw new Error('Expense amount must be greater than zero.')
  const method = input.method || 'cash'
  if (!['cash', 'bank', 'cheque'].includes(method)) throw new Error('Expense method must be cash, bank, or cheque.')
  const expense = record('expense', { category: input.category || 'Other', amount, date: dateOf(input.date), description: input.description || '', paidTo: input.paidTo || '', method, account: input.account || method })
  const next = { ...database, expenses: [expense, ...database.expenses], auditHistory: addAudit(database, 'expense', expense.id, `${expense.category} expense recorded`) }
  return { database: next, record: expense }
}

// Corrects a saved expense or withdrawal in place. Totals, reports and the daily closing are
// all worked out from this row, so they follow the new amount without a separate reversal.
export function updateExpense(database, input) {
  const expense = database.expenses.find((entry) => entry.id === input.expenseId)
  if (!expense) throw new Error('Expense could not be found.')
  const amount = input.amount == null ? Number(expense.amount || 0) : amountOf(input.amount)
  if (amount <= 0) throw new Error('Expense amount must be greater than zero.')
  const method = input.method || expense.method || 'cash'
  if (!['cash', 'bank', 'cheque'].includes(method)) throw new Error('Expense method must be cash, bank, or cheque.')
  const text = (value, saved) => value == null ? saved || '' : String(value).trim()
  const updated = {
    ...expense,
    category: text(input.category, expense.category) || 'Other',
    amount,
    date: dateOf(input.date || String(expense.date || '').slice(0, 10)),
    description: text(input.description, expense.description),
    paidTo: text(input.paidTo, expense.paidTo),
    method,
    account: !expense.account || expense.account === expense.method ? method : expense.account,
    updatedAt: now(),
  }
  const rupees = (value) => `Rs. ${Number(value || 0).toLocaleString()}`
  const changes = [
    ...(Number(expense.amount || 0) !== amount ? [`amount ${rupees(expense.amount)} to ${rupees(amount)}`] : []),
    ...['date', 'category', 'method', 'paidTo', 'description']
      .filter((key) => String(expense[key] || '') !== String(updated[key] || ''))
      .map((key) => `${key === 'paidTo' ? 'paid to' : key} ${expense[key] || 'blank'} to ${updated[key] || 'blank'}`),
  ]
  if (!changes.length) return { database, record: expense }
  const next = { ...database, expenses: database.expenses.map((entry) => entry.id === expense.id ? updated : entry), auditHistory: addAudit(database, 'expense-update', expense.id, `${expense.category || 'Other'} expense updated: ${changes.join(', ')}`) }
  return { database: next, record: updated }
}

export function updateChequeStatus(database, chequeId, status, options = {}) {
  const allowedStatuses = ['Pending', 'Deposited / Presented', 'Under Clearing', 'Cleared', 'Returned', 'Cancelled', 'Bounced', 'Bounced / Dishonoured', 'Rescheduled', 'Replaced', 'Paid by other method']
  if (!allowedStatuses.includes(status)) throw new Error('Choose a valid cheque transaction status.')
  const cheque = database.cheques.find((entry) => entry.id === chequeId)
  if (!cheque) throw new Error('Cheque could not be found.')
  if (options.bankCharges != null) amountOf(options.bankCharges)
  if (cheque.status === status && status !== 'Paid by other method') return { database, record: cheque }
  const previousStatus = cheque.status || 'Pending'
  const pendingStatuses = ['Pending', 'Deposited / Presented', 'Under Clearing', 'Rescheduled']
  const bounced = ['Returned', 'Bounced', 'Bounced / Dishonoured'].includes(status)
  if (status === 'Paid by other method' && !pendingStatuses.includes(previousStatus)) throw new Error('Only an unresolved cheque can be settled by another payment method.')
  if (status === 'Paid by other method' && (!['customer', 'supplier'].includes(cheque.partyType) || !cheque.partyId)) throw new Error('This cheque is missing its customer or supplier account link.')
  if (status === 'Paid by other method' && !['cash', 'bank'].includes(options.paymentMethod)) throw new Error('Choose cash or bank as the payment method.')
  if (status === 'Cancelled' && !pendingStatuses.includes(previousStatus)) throw new Error('Only unresolved cheques can be cancelled.')
  if (status === 'Cleared' && !pendingStatuses.includes(previousStatus)) throw new Error(`Cannot clear a ${previousStatus.toLowerCase()} cheque.`)
  if (bounced && !pendingStatuses.includes(previousStatus) && previousStatus !== 'Cleared') throw new Error(`Cannot bounce a ${previousStatus.toLowerCase()} cheque.`)
  // Replacing or rescheduling leaves the balance for a new cheque to carry. Doing it while
  // this cheque still has its amount applied would credit the party a second time.
  if (['Replaced', 'Rescheduled'].includes(status) && cheque.appliedToBalance) throw new Error(`Cannot ${status === 'Replaced' ? 'replace' : 'reschedule'} a cheque that has already settled its balance. Mark it returned first.`)
  const timestamp = now()
  const isOutsidePayment = status === 'Paid by other method'
  const previousOutsidePaid = Number(cheque.paidOutsideChequeAmount || 0)
  const outsidePaymentAmount = isOutsidePayment ? money(amountOf(options.settlementAmount)) : 0
  const remainingBeforePayment = Math.max(0, money(Number(cheque.amount || 0) - previousOutsidePaid))
  if (isOutsidePayment && (!outsidePaymentAmount || outsidePaymentAmount > remainingBeforePayment + 0.005)) throw new Error(`Payment must be greater than zero and no more than the remaining ${remainingBeforePayment.toLocaleString()} amount.`)
  const outsidePaidAmount = money(previousOutsidePaid + outsidePaymentAmount)
  const isFullySettledOutside = isOutsidePayment && outsidePaidAmount >= Number(cheque.amount || 0) - 0.005
  const nextStatus = isOutsidePayment && !isFullySettledOutside ? previousStatus : status
  const historyEntry = {
    previousStatus,
    status,
    date: timestamp,
    userId: String(options.actor?._id || ''),
    userName: options.actor?.name || '',
    remarks: String(options.remarks || '').trim(),
  }
  const updated = {
    ...cheque,
    status: nextStatus,
    statusHistory: [...(cheque.statusHistory || []), { ...historyEntry, status: isOutsidePayment && !isFullySettledOutside ? 'Partial payment recorded' : status }],
    ...(isOutsidePayment ? {
      paidOutsideChequeAmount: outsidePaidAmount,
      outsideChequePayments: [...(cheque.outsideChequePayments || []), { amount: outsidePaymentAmount, method: options.paymentMethod, date: dateOf(options.paymentDate), note: String(options.remarks || '').trim(), ...(options.bankDetails ? { bankDetails: options.bankDetails } : {}), recordedAt: timestamp }],
    } : {}),
    ...(status === 'Cleared' ? { clearedAt: timestamp, actualClearanceDate: dateOf() } : {}),
    ...(status === 'Cancelled' ? { cancelledAt: timestamp } : {}),
    ...(isFullySettledOutside ? { settledAt: timestamp, settledByMethod: options.paymentMethod } : {}),
    ...(bounced ? {
      bounceDate: options.bounceDate || dateOf(),
      bounceReason: String(options.bounceReason || options.remarks || '').trim(),
      bankCharges: amountOf(options.bankCharges || 0),
    } : {}),
  }
  let next = { ...database, cheques: database.cheques.map((entry) => entry.id === chequeId ? updated : entry) }
  if (isOutsidePayment) {
    const paymentDate = dateOf(options.paymentDate)
    const amount = outsidePaymentAmount
    const isCustomer = cheque.partyType === 'customer'
    const accountRows = isCustomer ? next.customers : next.suppliers
    const account = accountRows.find((entry) => entry.id === cheque.partyId && entry.active !== false)
    if (!account) throw new Error('The linked customer or supplier account could not be found.')
    if (!cheque.appliedToBalance) next = { ...next, [isCustomer ? 'customers' : 'suppliers']: updateBalance(accountRows, account.id, -amount) }
    if (!isCustomer && cheque.appliedToBalance) {
      let remaining = amount
      const payments = []
      for (const payment of next.payments) {
        if (remaining > 0 && payment.type === 'supplier-payment' && payment.method === 'cheque' && payment.referenceId === cheque.referenceId) {
          const applied = Math.min(remaining, Number(payment.amount || 0))
          remaining -= applied
          const rest = money(Number(payment.amount || 0) - applied)
          if (rest > 0) payments.push({ ...payment, amount: rest })
        } else payments.push(payment)
      }
      if (cheque.sourceType === 'purchase' && remaining > 0.005) throw new Error('The original supplier cheque payment could not be reconciled safely. No khata changes were saved.')
      next = { ...next, payments }
    }
    const bankDetails = options.bankDetails || null
    if (options.paymentMethod === 'bank' && !String(bankDetails?.bankName || '').trim()) throw new Error('Enter the bank name for the bank payment.')
    const bankAccount = options.paymentMethod === 'bank' && bankDetails?.bankAccountId
      ? (next.bankAccounts || []).find((entry) => entry.id === bankDetails.bankAccountId && entry.active !== false)
      : null
    if (bankDetails?.bankAccountId && !bankAccount) throw new Error('Choose an active bank account.')
    const payment = { type: isCustomer ? 'customer-payment' : 'supplier-payment', method: options.paymentMethod, amount, ...(bankDetails ? { bankDetails: { bankName: String(bankDetails.bankName).trim(), accountNumber: String(bankDetails.accountNumber || '').trim(), ...(bankAccount ? { bankAccountId: bankAccount.id } : {}) } } : {}), customerId: isCustomer ? cheque.partyId : undefined, supplierId: isCustomer ? undefined : cheque.partyId, referenceId: cheque.id, date: paymentDate, note: String(options.remarks || `Cheque ${cheque.number || cheque.id} settled outside cheque`).trim() }
    next = { ...next, payments: addPayment(next, payment) }
    if (options.paymentMethod === 'bank' && bankAccount) {
      const transaction = record('bank-transaction', { type: isCustomer ? 'deposit' : 'withdrawal', accountId: bankAccount.id, destinationAccountId: '', source: 'bank', destination: isCustomer ? 'bank' : 'external', amount, date: paymentDate, reference: cheque.id, note: `Cheque ${cheque.number || cheque.id} settled by bank payment` })
      next = { ...next, bankTransactions: [transaction, ...(next.bankTransactions || [])] }
    }
  }
  if (status === 'Cleared' && !cheque.appliedToBalance) {
    const clearedAmount = Math.max(0, money(Number(cheque.amount || 0) - Number(cheque.paidOutsideChequeAmount || 0)))
    if (cheque.partyType === 'customer' && cheque.partyId) next = { ...next, customers: updateBalance(next.customers, cheque.partyId, -clearedAmount) }
    if (cheque.partyType === 'supplier' && cheque.partyId) next = { ...next, suppliers: updateBalance(next.suppliers, cheque.partyId, -clearedAmount) }
    next = { ...next, cheques: next.cheques.map((entry) => entry.id === chequeId ? { ...entry, appliedToBalance: true, clearedByChequeAmount: clearedAmount } : entry), payments: clearedAmount ? addPayment(next, { type: cheque.partyType === 'customer' ? 'customer-payment' : 'supplier-payment', method: 'cheque-cleared', amount: clearedAmount, customerId: cheque.partyType === 'customer' ? cheque.partyId : undefined, supplierId: cheque.partyType === 'supplier' ? cheque.partyId : undefined, referenceId: cheque.referenceId, date: dateOf(), note: cheque.note || '' }) : next.payments }
  }
  if (bounced && cheque.appliedToBalance && (cheque.status === 'Cleared' || cheque.sourceType === 'purchase')) {
    const reversalAmount = cheque.sourceType === 'purchase' ? Math.max(0, Number(cheque.amount || 0) - Number(cheque.paidOutsideChequeAmount || 0)) : Number(cheque.clearedByChequeAmount ?? Math.max(0, Number(cheque.amount || 0) - Number(cheque.paidOutsideChequeAmount || 0)))
    if (cheque.partyType === 'customer' && cheque.partyId) next = { ...next, customers: updateBalance(next.customers, cheque.partyId, reversalAmount) }
    if (cheque.partyType === 'supplier' && cheque.partyId) next = { ...next, suppliers: updateBalance(next.suppliers, cheque.partyId, reversalAmount) }
    next = { ...next, cheques: next.cheques.map((entry) => entry.id === chequeId ? { ...entry, appliedToBalance: false } : entry), payments: reversalAmount ? addPayment(next, { type: 'cheque-reversal', method: 'cheque-returned', amount: reversalAmount, customerId: cheque.partyType === 'customer' ? cheque.partyId : undefined, supplierId: cheque.partyType === 'supplier' ? cheque.partyId : undefined, referenceId: cheque.referenceId, date: dateOf() }) : next.payments }
  }
  if (bounced && Number(updated.bankCharges || 0) > 0) {
    const charge = record('expense', { category: 'Bank Charges', amount: Number(updated.bankCharges), date: updated.bounceDate, description: `Bounce charges for cheque ${cheque.number || cheque.id}`, paidTo: cheque.bank || '', method: 'bank', account: 'bank' })
    next = { ...next, expenses: [charge, ...next.expenses] }
  }
  const auditDescription = isOutsidePayment ? `${isFullySettledOutside ? 'Cheque fully settled' : 'Partial cheque payment recorded'} · Rs. ${outsidePaymentAmount.toLocaleString()} by ${options.paymentMethod}` : `Cheque marked ${status.toLowerCase()}`
  const auditHistory = [...next.auditHistory, record('audit', { type: 'cheque-status', referenceId: cheque.id, description: `${auditDescription}${historyEntry.remarks ? `: ${historyEntry.remarks}` : ''}`, date: timestamp, userId: historyEntry.userId, userName: historyEntry.userName })]
  next = { ...next, auditHistory }
  return { database: next, record: next.cheques.find((entry) => entry.id === chequeId) }
}

export function updateChequeDetails(database, input, actor = null) {
  const cheque = database.cheques.find((entry) => entry.id === input.chequeId)
  if (!cheque) throw new Error('Cheque could not be found.')
  const dueDate = String(input.expectedClearanceDate ?? cheque.expectedClearanceDate ?? '')
  if (dueDate) requireDate(dueDate)
  if (!dueDate && (cheque.expectedClearanceDate || cheque.dueDate)) throw new Error('A cheque due date cannot be removed. Reschedule to a valid date.')
  if (dueDate && Number.isNaN(Date.parse(`${dueDate}T00:00:00Z`))) throw new Error('Enter a valid expected clearance date.')
  const oldDate = cheque.expectedClearanceDate || ''
  const changedDate = dueDate !== oldDate
  const remark = String(input.remarks || '').trim()
  if (changedDate && !remark) throw new Error('Enter a reason when rescheduling a cheque.')
  const timestamp = now()
  const updated = {
    ...cheque,
    expectedClearanceDate: dueDate,
    notes: input.notes == null ? cheque.notes || '' : String(input.notes).trim(),
    followUpNote: input.followUpNote == null ? cheque.followUpNote || '' : String(input.followUpNote).trim(),
    ...(changedDate ? {
      status: ['Pending', 'Deposited / Presented', 'Under Clearing'].includes(cheque.status) ? 'Rescheduled' : cheque.status,
      rescheduleCount: Number(cheque.rescheduleCount || 0) + 1,
      rescheduleHistory: [...(cheque.rescheduleHistory || []), { previousDate: oldDate, updatedDate: dueDate, date: timestamp, reason: remark, userId: String(actor?._id || ''), userName: actor?.name || '' }],
      statusHistory: [...(cheque.statusHistory || []), { previousStatus: cheque.status || 'Pending', status: 'Rescheduled', date: timestamp, userId: String(actor?._id || ''), userName: actor?.name || '', remarks: remark }],
    } : {}),
  }
  const next = { ...database, cheques: database.cheques.map((entry) => entry.id === cheque.id ? updated : entry), auditHistory: [...database.auditHistory, record('audit', { type: changedDate ? 'cheque-rescheduled' : 'cheque-follow-up', referenceId: cheque.id, description: changedDate ? `Cheque rescheduled from ${oldDate} to ${dueDate}: ${remark}` : `Cheque follow-up updated${remark ? `: ${remark}` : ''}`, date: timestamp, userId: String(actor?._id || ''), userName: actor?.name || '' })] }
  return { database: next, record: updated }
}

export function deletePendingCheque(database, chequeId, actor = null) {
  const cheque = database.cheques.find((entry) => entry.id === chequeId)
  if (!cheque) throw new Error('Cheque could not be found.')
  if (cheque.status !== 'Pending') throw new Error('Only pending cheques can be deleted. Update cleared or returned cheques through their status instead.')
  const next = { ...database, cheques: database.cheques.filter((entry) => entry.id !== chequeId), auditHistory: addAudit(database, 'cheque-delete', cheque.id, `Pending cheque ${cheque.number || cheque.id} deleted`) }
  return { database: next, record: cheque }
}

export function recordHeldOrder(database, input) {
  if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('A held order must contain at least one item.')
  const kind = String(input.kind || input.orderKind || 'held')
  if (!['held', 'draft', 'quotation', 'reservation'].includes(kind)) throw new Error('Order kind must be held, draft, quotation, or reservation.')
  const items = input.items.map((item) => {
    const quantity = positiveQuantity(item.quantity)
    if (item.isReturn || item.returnQuantity) return { ...item, lineId: item.lineId || makeId('held-line'), quantity, remainingQuantity: quantity }
    const product = getProduct(database.products, item)
    return { ...item, lineId: item.lineId || makeId('held-line'), productId: product.id, name: product.name, code: product.code, quantity, remainingQuantity: quantity }
  })
  const reservesStock = kind !== 'quotation'
  const held = record('held', { ...input, items, kind, status: 'held', date: dateOf(input.date) })
  const products = reservesStock ? database.products.map((product) => {
    const heldQuantity = items.filter((item) => !item.isReturn && !item.returnQuantity && item.productId === product.id).reduce((sum, item) => sum + item.quantity, 0)
    if (!heldQuantity) return product
    if (Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0) < heldQuantity) throw new Error(`Not enough stock to reserve ${product.name}.`)
    return { ...product, reservedQuantity: Number(product.reservedQuantity || 0) + heldQuantity }
  }) : database.products
  const next = { ...database, products, heldOrders: [held, ...database.heldOrders], auditHistory: addAudit(database, 'held-order', held.id, kind === 'quotation' ? 'Quotation saved' : 'Order held and stock reserved') }
  return { database: next, record: held }
}

export function releaseHeldOrder(database, heldId, disposition = 'resumed') {
  const held = database.heldOrders.find((entry) => entry.id === heldId)
  if (!held) throw new Error('Held order could not be found.')
  const products = held.kind === 'quotation' ? database.products : database.products.map((product) => {
    const quantity = held.items.filter((item) => !item.isReturn && !item.returnQuantity && (item.productId ? item.productId === product.id : legacyHeldItemMatches(database.products, item, product))).reduce((sum, item) => sum + Number(item.remainingQuantity ?? item.quantity), 0)
    return quantity ? { ...product, reservedQuantity: Math.max(0, Number(product.reservedQuantity || 0) - quantity) } : product
  })
  const next = { ...database, products, heldOrders: database.heldOrders.filter((entry) => entry.id !== heldId), auditHistory: addAudit(database, `held-order-${disposition}`, held.id, `Held order ${disposition}`) }
  return { database: next, record: held }
}

function legacyHeldItemMatches(products, item, product) {
  const code = String(item.code || '').trim().toLowerCase()
  if (code) {
    const matches = products.filter((entry) => entry.code?.trim().toLowerCase() === code)
    return matches.length === 1 && matches[0].id === product.id
  }
  const name = String(item.name || '').trim().toLowerCase()
  const matches = products.filter((entry) => entry.name?.trim().toLowerCase() === name)
  return matches.length === 1 && matches[0].id === product.id
}

export function calculateDailyClosing(database, date) {
  const dateOnly = (value) => String(value || '').slice(0, 10)
  const sameDate = (entry) => dateOnly(entry.date) === date
  const opening = database.dailyClosings.find((entry) => entry.type === 'opening' && sameDate(entry))?.amount || 0
  const sumPayment = (predicate) => database.payments.filter((entry) => sameDate(entry) && predicate(entry)).reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const salesOnDate = database.sales.filter((sale) => dateOnly(sale.date) === date)
  const salePaymentTotal = (method) => salesOnDate.reduce((sum, sale) => {
    const payments = sale.payments || {}
    return sum + (method === 'bank' ? Number(payments.bank ?? payments.bankTransfer ?? 0) : Number(payments[method] || 0))
  }, 0)
  const linkedSalePaymentTotal = (method) => sumPayment((entry) => entry.type === 'customer-payment' && entry.method === method && salesOnDate.some((sale) => sale.id === entry.referenceId && !sale.payments))
  const cashSales = salePaymentTotal('cash') + linkedSalePaymentTotal('cash')
  const bankSales = salePaymentTotal('bank') + linkedSalePaymentTotal('bank')
  const chequeSales = salePaymentTotal('cheque') + linkedSalePaymentTotal('cheque')
  const creditSales = salesOnDate.reduce((sum, sale) => sum + Number(sale.payments?.credit ?? sale.payments?.khata ?? Math.max(0, Number(sale.total || 0) - Number(sale.payments?.cash || 0) - Number(sale.payments?.bank || sale.payments?.bankTransfer || 0) - Number(sale.payments?.cheque || 0))), 0)
  const customerPayments = sumPayment((entry) => entry.type === 'customer-payment' && entry.method === 'cash' && !database.sales.some((sale) => sale.id === entry.referenceId))
  const supplierPayments = sumPayment((entry) => entry.type === 'supplier-payment' && entry.method === 'cash')
  const expensesOnDate = database.expenses.filter(sameDate)
  const expenseTotal = expensesOnDate.reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const cashExpenses = expensesOnDate.filter((entry) => entry.method === 'cash').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const bankExpenses = expensesOnDate.filter((entry) => entry.method === 'bank').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const chequeExpenses = expensesOnDate.filter((entry) => entry.method === 'cheque').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const cashRefunds = sumPayment((entry) => entry.type === 'customer-refund' && entry.method === 'cash')
  const bankCustomerPayments = sumPayment((entry) => entry.type === 'customer-payment' && entry.method === 'bank' && !database.sales.some((sale) => sale.id === entry.referenceId))
  const cashOtherReceipts = (database.financeEntries || []).filter((entry) => sameDate(entry) && entry.type === 'capital' && entry.method === 'cash').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const bankTransactions = (database.bankTransactions || []).filter((entry) => sameDate(entry))
  const cashWithdrawals = bankTransactions.filter((entry) => entry.type === 'withdrawal' && entry.destination === 'cash').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const cashDeposits = bankTransactions.filter((entry) => entry.type === 'deposit' && entry.source === 'cash').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const expectedCash = money(opening + cashSales + customerPayments + cashOtherReceipts + cashWithdrawals - cashExpenses - cashRefunds - cashDeposits)
  return { date, opening, cashSales, bankSales, bankCustomerPayments, chequeSales, creditSales, customerPayments, cashOtherReceipts, supplierPayments, expenseTotal, cashExpenses, bankExpenses, chequeExpenses, cashRefunds, cashWithdrawals, cashDeposits, expectedCash }
}

export function calculateBankBalanceSummary(database, date) {
  const accounts = database.bankAccounts || []
  const transactions = database.bankTransactions || []
  const records = database.bankBalanceRecords || []
  const rows = accounts.map((account) => {
    const accountRecords = records.filter((entry) => entry.accountId === account.id && entry.date < date)
      .sort((left, right) => right.date.localeCompare(left.date) || String(right.createdAt).localeCompare(String(left.createdAt)))
    const previous = accountRecords[0] || null
    const baseline = Number(previous?.closingBalance ?? account.openingBalance ?? 0)
    const fromDate = previous?.date || ''
    let expectedBalance = baseline
    for (const transaction of transactions) {
      if (transaction.date > date || transaction.date <= fromDate) continue
      const amount = Number(transaction.amount || 0)
      if (transaction.accountId === account.id) {
        if (transaction.type === 'withdrawal' || transaction.type === 'transfer') expectedBalance -= amount
        if (transaction.type === 'deposit') expectedBalance += amount
      }
      if (['transfer', 'withdrawal'].includes(transaction.type) && transaction.destination === 'account' && transaction.destinationAccountId === account.id) expectedBalance += amount
    }
    expectedBalance = money(expectedBalance)
    const dayRecord = records.filter((entry) => entry.accountId === account.id && entry.date === date)
      .sort((left, right) => Number(right.revision || 0) - Number(left.revision || 0) || String(right.createdAt).localeCompare(String(left.createdAt)))[0]
    const currentBalance = Number(dayRecord?.closingBalance ?? expectedBalance)
    return {
      accountId: account.id,
      name: account.name,
      active: account.active !== false,
      previousBalance: money(previous?.closingBalance ?? account.openingBalance ?? 0),
      expectedBalance,
      currentBalance: money(currentBalance),
      difference: dayRecord ? money(currentBalance - Number(dayRecord.expectedBalance ?? expectedBalance)) : 0,
      note: dayRecord?.note || '',
      lastUpdatedAt: dayRecord?.createdAt || null,
    }
  })
  return {
    date,
    accounts: rows,
    previousTotal: money(rows.filter((row) => row.active).reduce((sum, row) => sum + row.previousBalance, 0)),
    expectedTotal: money(rows.filter((row) => row.active).reduce((sum, row) => sum + row.expectedBalance, 0)),
    currentTotal: money(rows.filter((row) => row.active).reduce((sum, row) => sum + row.currentBalance, 0)),
  }
}

export function createBankAccount(database, input, actor = null) {
  const name = String(input.name || '').trim()
  if (!name) throw new Error('Enter a bank or wallet name.')
  if ((database.bankAccounts || []).some((entry) => entry.name.toLowerCase() === name.toLowerCase())) throw new Error('A bank account with this name already exists.')
  const account = record('bank-account', { name, openingBalance: money(amountOf(input.openingBalance ?? 0)), active: true, createdById: String(actor?._id || ''), createdByName: actor?.name || '' })
  const next = { ...database, bankAccounts: [account, ...(database.bankAccounts || [])], auditHistory: addAudit(database, 'bank-account-created', account.id, `Bank account ${name} created`) }
  return { database: next, record: account }
}

export function updateBankAccount(database, input, actor = null) {
  const account = (database.bankAccounts || []).find((entry) => entry.id === input.accountId)
  if (!account) throw new Error('Bank account could not be found.')
  const name = input.name == null ? account.name : String(input.name).trim()
  if (!name) throw new Error('Enter a bank or wallet name.')
  if ((database.bankAccounts || []).some((entry) => entry.id !== account.id && entry.name.toLowerCase() === name.toLowerCase())) throw new Error('A bank account with this name already exists.')
  const updated = { ...account, name, active: input.active == null ? account.active !== false : Boolean(input.active), updatedAt: now(), updatedById: String(actor?._id || ''), updatedByName: actor?.name || '' }
  const next = { ...database, bankAccounts: database.bankAccounts.map((entry) => entry.id === account.id ? updated : entry), auditHistory: addAudit(database, 'bank-account-updated', account.id, `Bank account ${name} updated`) }
  return { database: next, record: updated }
}

export function recordBankTransaction(database, input, actor = null) {
  const type = input.type
  if (!['withdrawal', 'deposit', 'transfer'].includes(type)) throw new Error('Bank transaction must be a withdrawal, deposit, or transfer.')
  const amount = money(amountOf(input.amount))
  if (amount <= 0) throw new Error('Enter an amount greater than zero.')
  const transactionDate = dateOf(input.date)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(transactionDate) || Number.isNaN(Date.parse(`${transactionDate}T00:00:00Z`))) throw new Error('Enter a valid transaction date.')
  const account = (database.bankAccounts || []).find((entry) => entry.id === input.accountId && entry.active !== false)
  if (!account) throw new Error('Select an active bank account.')
  const destinationAccount = input.destinationAccountId
    ? database.bankAccounts.find((entry) => entry.id === input.destinationAccountId && entry.active !== false)
    : null
  if (type === 'transfer' && (!destinationAccount || destinationAccount.id === account.id)) throw new Error('Choose a different active destination bank account.')
  if (type === 'withdrawal' && input.destination === 'account' && (!destinationAccount || destinationAccount.id === account.id)) throw new Error('Choose a different active destination account.')
  const transaction = record('bank-transaction', {
    type,
    accountId: account.id,
    destinationAccountId: destinationAccount?.id || '',
    source: type === 'deposit' ? 'cash' : 'bank',
    destination: type === 'withdrawal' ? (input.destination === 'account' ? 'account' : 'cash') : type === 'transfer' ? 'account' : 'bank',
    amount,
    date: transactionDate,
    reference: String(input.reference || '').trim(),
    note: String(input.note || '').trim(),
    responsibleUserId: String(actor?._id || ''),
    responsibleUserName: actor?.name || '',
  })
  const next = { ...database, bankTransactions: [transaction, ...(database.bankTransactions || [])], auditHistory: addAudit(database, 'bank-transaction', transaction.id, `${type} of Rs. ${amount} from ${account.name} recorded`) }
  return { database: next, record: transaction }
}

export function saveBankBalances(database, input, actor = null) {
  const date = dateOf(input.date)
  if (!Array.isArray(input.balances) || !input.balances.length) throw new Error('Enter at least one bank closing balance.')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error('Enter a valid bank closing date.')
  const records = [...(database.bankBalanceRecords || [])]
  const createdAt = now()
  for (const entry of input.balances) {
    const account = database.bankAccounts.find((row) => row.id === entry.accountId && row.active !== false)
    if (!account) throw new Error('A selected bank account is missing or inactive.')
    if (entry.closingBalance == null || entry.closingBalance === '' || !Number.isFinite(Number(entry.closingBalance))) throw new Error(`Enter a valid closing balance for ${account.name}.`)
    const closingBalance = money(amountOf(entry.closingBalance))
    const summary = calculateBankBalanceSummary({ ...database, bankBalanceRecords: records }, date)
    const expectedBalance = summary.accounts.find((row) => row.accountId === account.id)?.expectedBalance ?? Number(account.openingBalance || 0)
    const revision = records.filter((row) => row.accountId === account.id && row.date === date).reduce((highest, row) => Math.max(highest, Number(row.revision || 0)), 0) + 1
    records.unshift(record('bank-balance', {
      accountId: account.id,
      accountName: account.name,
      date,
      closingBalance,
      previousBalance: summary.accounts.find((row) => row.accountId === account.id)?.previousBalance || 0,
      expectedBalance,
      difference: money(closingBalance - expectedBalance),
      note: String(entry.note || '').trim(),
      revision,
      createdAt,
      responsibleUserId: actor?.id || '',
      responsibleUserName: actor?.name || '',
    }))
  }
  const next = { ...database, bankBalanceRecords: records, auditHistory: addAudit(database, 'bank-balances-saved', date, `Bank closing balances saved for ${date}`) }
  return { database: next, record: records.filter((entry) => entry.date === date && entry.createdAt === createdAt) }
}

export function financialPeriodDatabase(database, from = '', to = '') {
  const inRange = (value) => { const date = String(value || '').slice(0, 10); return (!from || date >= from) && (!to || date <= to) }
  const byId = new Map(database.sales.map(sale => [sale.id, sale]))
  return { ...database,
    sales: database.sales.filter(sale => inRange(sale.date)).map(sale => ({ ...sale, total: Number(sale.total ?? sale.totalAmount ?? 0) + Number(sale.returnTotal || 0), returnTotal: 0, items: (sale.items || []).filter(item => !item.isReturn) })),
    returns: database.returns.filter(entry => inRange(byId.get(entry.saleId)?.date || entry.saleDate || entry.date)).map(entry => {
      const item = byId.get(entry.saleId)?.items?.find(item => entry.lineId ? item.lineId === entry.lineId : item.productId === entry.productId)
      return { ...entry, refundType: entry.refundType === 'sale-adjustment' ? 'financial-adjustment' : entry.refundType, unitCostAtSale: entry.unitCostAtSale ?? item?.unitCostAtSale ?? item?.costPrice ?? 0 }
    }),
    expenses: database.expenses.filter(entry => inRange(entry.date)),
  }
}

export function calculateBusinessTotals(database) {
  const getGrossBilled = (sale) => Number(sale.subtotal ?? (sale.items || []).filter((item) => !item.isReturn).reduce((sum, item) => sum + Number(item.lineTotal ?? Number(item.quantity || 0) * Number(item.unitPrice ?? item.price ?? 0)), 0))
  const getDiscount = (sale) => Number(sale.discount || 0)
  const getBillReturns = (sale) => Number(sale.returnTotal || 0)
  const getNetBill = (sale) => Number(sale.total ?? sale.totalAmount ?? (getGrossBilled(sale) - getDiscount(sale) - getBillReturns(sale)))
  const grossBilled = database.sales.reduce((sum, sale) => sum + getGrossBilled(sale), 0)
  const discounts = database.sales.reduce((sum, sale) => sum + getDiscount(sale), 0)
  const billReturnAdjustments = database.sales.reduce((sum, sale) => sum + getBillReturns(sale), 0)
  const returnsProcessedSeparately = database.returns.filter((entry) => entry.refundType !== 'sale-adjustment')
  const separateReturnAmount = returnsProcessedSeparately.reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const netSales = database.sales.reduce((sum, sale) => sum + getNetBill(sale), 0) - separateReturnAmount
  const billCost = database.sales.reduce((sum, sale) => sum + (sale.items || []).reduce((subtotal, item) => {
    const direction = item.oldItemReturn && item.returnCondition === 'damaged' ? 0 : item.isReturn && (item.returnCondition === 'sellable' || item.oldItemReturn && item.returnCondition === 'replace') ? -1 : 1
    return subtotal + direction * Number(item.quantity || 0) * Number(item.unitCostAtSale || 0)
  }, 0), 0)
  const separateSellableReturnCost = returnsProcessedSeparately.filter((entry) => entry.condition === 'sellable' || entry.condition === 'Sellable stock').reduce((sum, entry) => sum + Number(entry.quantity || 0) * Number(entry.unitCostAtSale || 0), 0)
  const costOfGoods = billCost - separateSellableReturnCost
  const expenses = database.expenses.reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  return {
    grossBilled,
    discounts,
    billReturnAdjustments,
    separateReturnAmount,
    netSales,
    costOfGoods,
    estimatedGrossProfit: netSales - costOfGoods,
    expenses,
    estimatedNetResult: netSales - costOfGoods - expenses,
  }
}

export function calculateAccountLedger(database, accountType, accountId) {
  const isCustomer = accountType === 'customer'
  if (!isCustomer && accountType !== 'supplier') throw new Error('Account type must be customer or supplier.')
  const collection = isCustomer ? 'customers' : 'suppliers'
  const account = database[collection].find((entry) => entry.id === accountId)
  if (!account) throw new Error(`The ${accountType} account could not be found.`)
  const entries = [
    ...(Number(account.openingBalance || 0) ? [{ id: `opening-${account.id}`, date: account.createdAt?.slice(0, 10) || '', title: 'Opening balance', amount: Math.abs(Number(account.openingBalance)), direction: Number(account.openingBalance) < 0 ? 'credit' : 'debit' }] : []),
    ...(isCustomer
      ? database.sales.filter((sale) => sale.customerId === account.id).map((sale) => ({ id: sale.id, date: sale.date, title: `Sale ${sale.number || ''}`.trim(), amount: Number(sale.total || 0), direction: 'debit' }))
      : database.purchases.filter((purchase) => purchase.supplierId === account.id).map((purchase) => ({ id: purchase.id, date: purchase.date, title: `Stock purchase · ${receivingLabel(purchase)}`, batchNumber: receivingLabel(purchase), amount: Number(purchase.total || 0), direction: 'debit' }))),
    ...database.payments.filter((payment) => payment[isCustomer ? 'customerId' : 'supplierId'] === account.id).map((payment) => ({ id: payment.id, date: payment.date, title: payment.note || `${payment.method} ${payment.type === 'cheque-reversal' ? 'returned' : 'payment'}`, amount: Number(payment.amount || 0), direction: payment.type === 'cheque-reversal' ? 'debit' : 'credit' })),
    ...(isCustomer ? (database.accountAdjustments || []).filter((entry) => entry.customerId === account.id).map((entry) => ({ id: entry.id, date: entry.date, title: entry.direction === 'debit' ? 'Balance increased' : 'Balance reduced', reason: entry.reason, note: entry.reason, amount: Number(entry.amount || 0), direction: entry.direction })) : []),
    ...(isCustomer
      ? database.returns.filter((entry) => entry.customerId === account.id && entry.refundType !== 'sale-adjustment').map((entry) => ({ id: entry.id, date: entry.date, title: entry.refundType === 'cash' ? `Cash refund · ${entry.itemName}` : `Khata return · ${entry.itemName}`, amount: Number(entry.amount || 0), direction: entry.refundType === 'cash' ? 'memo' : 'credit' }))
      : database.supplierReturns.filter((entry) => entry.supplierId === account.id).map((entry) => ({ id: entry.id, date: entry.date, title: `Return · ${entry.itemName}`, amount: Number(entry.amount || 0), direction: 'credit' }))),
    ...(!isCustomer ? database.claims.filter((claim) => claim.supplierId === account.id && claim.status === 'Approved').map((claim) => ({ id: claim.id, date: claim.date, title: 'Approved defect claim', amount: Number(claim.amount || 0), direction: 'credit' })) : []),
  ].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
  const calculatedBalance = entries.reduce((balance, entry) => balance + (entry.direction === 'debit' ? entry.amount : entry.direction === 'credit' ? -entry.amount : 0), 0)
  return { entries, calculatedBalance, storedBalance: Number(account.balance || 0) }
}

export function validateBackup(data) {
  const currentFormat = data?.version === APP_DB_VERSION
  if (data && data.version == null && Array.isArray(data.customers) && Array.isArray(data.savedBills) && Array.isArray(data.heldBills)) {
    const legacy = createEmptyDatabase()
    legacy.customers = data.customers.map((customer, index) => ({ ...customer, id: String(customer.id || `legacy-customer-${index + 1}`), openingBalance: Number(customer.openingBalance || 0), balance: Number(customer.balance ?? customer.openingBalance ?? 0) }))
    legacy.sales = data.savedBills.map((bill, index) => ({ ...bill, id: String(bill.id || `legacy-sale-${index + 1}`), items: (bill.items || []).map((item, lineIndex) => ({ ...item, lineId: String(item.lineId || item.id || `legacy-line-${index + 1}-${lineIndex + 1}`), price: Number(item.price ?? item.unitPrice ?? 0), unitPrice: Number(item.unitPrice ?? item.price ?? 0) })) }))
    legacy.heldOrders = data.heldBills.map((bill, index) => ({ ...bill, id: String(bill.id || `legacy-held-${index + 1}`), status: 'held', items: (bill.items || []).map((item, lineIndex) => ({ ...item, lineId: String(item.lineId || item.id || `legacy-held-line-${index + 1}-${lineIndex + 1}`) })) }))
    data = legacy
  }
  if (data?.version === 1) {
    data = {
      ...data,
      version: APP_DB_VERSION,
      sales: (data.sales || []).map((sale) => ({ ...sale, items: (sale.items || []).map((item, index) => ({ ...item, lineId: item.lineId || item.id || `migrated-${sale.id}-${index}`, unitPrice: Number(item.unitPrice ?? item.price ?? 0), price: Number(item.price ?? item.unitPrice ?? 0), unitCostAtSale: Number(item.unitCostAtSale || 0) })) })),
      purchases: (data.purchases || []).map((purchase) => ({ ...purchase, items: (purchase.items || []).map((item, index) => ({ ...item, lineId: item.lineId || `migrated-${purchase.id}-${index}` })) })),
    }
  }
  if (!data || typeof data !== 'object' || data.version !== APP_DB_VERSION) throw new Error('Unsupported or invalid application backup.')
  const database = createEmptyDatabase()
  const additiveCollections = new Set(['bankAccounts', 'bankTransactions', 'bankBalanceRecords', 'accountAdjustments'])
  for (const key of Object.keys(database)) {
    if (Array.isArray(database[key])) {
      if (!Array.isArray(data[key]) && !additiveCollections.has(key)) throw new Error(`Backup is missing a valid ${key} collection.`)
      const rows = data[key] || []
      const ids = new Set()
      for (const item of rows) {
        if (!item || typeof item !== 'object' || !item.id || ids.has(item.id)) throw new Error(`The ${key} collection contains an invalid or duplicate ID.`)
        ids.add(item.id)
      }
      database[key] = rows
    } else if (key === 'version') {
      database.version = APP_DB_VERSION
    } else if (data[key] && typeof data[key] === 'object' && !Array.isArray(data[key])) {
      database[key] = data[key]
    }
  }
  validateBackupNumbers(database)
  if (currentFormat) validateRelationships(database)
  return database
}

function validateRelationships(database) {
  const assertReference = (collection, id, description) => {
    if (id && !database[collection].some((entry) => entry.id === id)) throw new Error(`Backup contains a ${description} linked to a missing record.`)
  }
  for (const sale of database.sales) {
    assertReference('customers', sale.customerId, 'sale/customer relationship')
    for (const item of sale.items || []) assertReference('products', item.productId, 'sale item/product relationship')
  }
  for (const purchase of database.purchases) {
    assertReference('suppliers', purchase.supplierId, 'purchase/supplier relationship')
    for (const item of purchase.items || []) {
      assertReference('products', item.productId, 'purchase item/product relationship')
      if (purchase.batchNumber && !item.batchNumber) throw new Error('Receiving items must retain their assigned Batch Number.')
    }
  }
  for (const product of database.products) {
    if (!product.purchaseId) continue
    assertReference('purchases', product.purchaseId, 'stock/receiving relationship')
    const purchase = database.purchases.find((entry) => entry.id === product.purchaseId)
    const linkedItemBatch = (purchase.items || []).some((item) => item.productId === product.id && item.batchNumber === product.batchNumber)
    if (purchase.batchNumber && product.batchNumber !== purchase.batchNumber && !linkedItemBatch) throw new Error('Received stock must retain its bill or item Batch Number.')
  }
  for (const entry of database.returns) {
    assertReference('sales', entry.saleId, 'customer return/sale relationship')
    assertReference('sales', entry.adjustmentSaleId, 'customer return/adjustment relationship')
    assertReference('products', entry.productId, 'customer return/product relationship')
  }
  for (const entry of database.supplierReturns) {
    assertReference('purchases', entry.purchaseId, 'supplier return/purchase relationship')
    assertReference('suppliers', entry.supplierId, 'supplier return/supplier relationship')
    assertReference('products', entry.productId, 'supplier return/product relationship')
  }
  for (const entry of database.payments) {
    assertReference('customers', entry.customerId, 'payment/customer relationship')
    assertReference('suppliers', entry.supplierId, 'payment/supplier relationship')
  }
  for (const entry of database.accountAdjustments || []) assertReference('customers', entry.customerId, 'customer balance adjustment/customer relationship')
  for (const entry of database.cheques) {
    assertReference(entry.partyType === 'supplier' ? 'suppliers' : 'customers', entry.partyId, 'cheque/account relationship')
  }
  for (const entry of database.stockMovements) assertReference('products', entry.productId, 'stock movement/product relationship')
  for (const entry of database.heldOrders) {
    for (const item of entry.items || []) assertReference('products', item.productId, 'held item/product relationship')
  }
  for (const entry of database.claims) {
    assertReference('products', entry.productId, 'claim/product relationship')
    assertReference('suppliers', entry.supplierId, 'claim/supplier relationship')
  }
  for (const transaction of database.bankTransactions) {
    assertReference('bankAccounts', transaction.accountId, 'bank transaction/account relationship')
    assertReference('bankAccounts', transaction.destinationAccountId, 'bank transfer destination/account relationship')
  }
  for (const balance of database.bankBalanceRecords) assertReference('bankAccounts', balance.accountId, 'bank balance/account relationship')
}

export function createManualCheque(database, input, actor = null) {
  const idempotencyKey = String(input.idempotencyKey || '').trim()
  const actorId = String(actor?._id || actor?.id || '')
  const fingerprint = idempotencyKey ? JSON.stringify({
    direction: input.direction || 'received', partyType: input.partyType || '', partyId: input.partyId || '',
    amount: Number(input.amount), number: String(input.number || '').trim(), bank: String(input.bank || '').trim(),
    issued: input.issued || input.date || '', dueDate: input.dueDate || '',
    expectedClearanceDate: input.expectedClearanceDate || '', notes: String(input.notes || '').trim(),
    sourceType: input.sourceType || 'manual', referenceId: input.referenceId || '',
  }) : ''
  if (idempotencyKey) {
    const existing = database.cheques.find((entry) => entry.idempotencyKey === idempotencyKey && entry.idempotencyActorId === actorId)
    if (existing) {
      if (existing.idempotencyFingerprint !== fingerprint) throw new Error('This cheque submission key was already used for different details.')
      return { database, record: existing }
    }
  }
  const amount = amountOf(input.amount)
  if (!amount) throw new Error('Cheque amount must be greater than zero.')
  if (input.direction && !['given', 'received'].includes(input.direction)) throw new Error('Cheque direction must be received or given.')
  if (input.partyType && !['customer', 'supplier'].includes(input.partyType)) throw new Error('Cheque party must be customer or supplier.')
  if (!String(input.number || '').trim()) throw new Error('Cheque number is required.')
  if (!String(input.bank || '').trim()) throw new Error('Cheque bank is required.')
  if (input.dueDate) requireDate(input.dueDate)
  if (input.expectedClearanceDate) requireDate(input.expectedClearanceDate)
  const direction = input.direction === 'given' ? 'given' : 'received'
  const partyType = input.partyType || (direction === 'given' ? 'supplier' : 'customer')
  const collection = partyType === 'supplier' ? 'suppliers' : 'customers'
  const party = database[collection].find((entry) => entry.id === input.partyId)
  if (!party) throw new Error(`The ${partyType} account could not be found.`)
  const cheque = record('cheque', {
    direction,
    partyType,
    partyId: party.id,
    party: party.name,
    amount,
    number: String(input.number || '').trim(),
    bank: String(input.bank || '').trim(),
    issued: dateOf(input.issued || input.date),
    dueDate: input.dueDate || input.expectedClearanceDate || '',
    expectedClearanceDate: input.expectedClearanceDate || '',
    notes: String(input.notes || '').trim(),
    sourceType: input.sourceType || 'manual',
    referenceId: input.referenceId || '',
    status: 'Pending',
    ...(idempotencyKey ? { idempotencyKey, idempotencyFingerprint: fingerprint, idempotencyActorId: actorId } : {}),
    createdById: String(actor?._id || ''),
    createdByName: actor?.name || '',
  })
  const next = { ...database, cheques: [cheque, ...database.cheques], auditHistory: addAudit(database, 'cheque', cheque.id, `Manual ${direction} cheque recorded`) }
  return { database: next, record: cheque }
}

export function updateClaimDetails(database, input) {
  const claim = database.claims.find((entry) => entry.id === input.claimId)
  if (!claim) throw new Error('Claim could not be found.')
  const updated = {
    ...claim,
    dispatchDate: input.dispatchDate ?? claim.dispatchDate ?? '',
    dispatchReference: input.dispatchReference ?? claim.dispatchReference ?? '',
    expectedCreditDate: input.expectedCreditDate ?? claim.expectedCreditDate ?? '',
    physicalStatus: input.physicalStatus ?? claim.physicalStatus ?? 'quarantine',
    financialStatus: input.financialStatus ?? claim.financialStatus ?? 'pending',
    note: input.note ?? claim.note ?? '',
    updatedAt: now(),
  }
  const next = { ...database, claims: database.claims.map((entry) => entry.id === claim.id ? updated : entry), auditHistory: addAudit(database, 'claim-update', claim.id, 'Claim dispatch or credit details updated') }
  return { database: next, record: updated }
}

export function replaceCheque(database, input, actor = null) {
  const cheque = database.cheques.find((entry) => entry.id === input.chequeId)
  if (!cheque) throw new Error('Cheque could not be found.')
  const pendingStatuses = ['Pending', 'Deposited / Presented', 'Under Clearing', 'Rescheduled']
  if (!pendingStatuses.includes(cheque.status || 'Pending')) throw new Error('Only an unresolved cheque can be replaced.')
  const remaining = money(Math.max(0, Number(cheque.amount || 0) - Number(cheque.paidOutsideChequeAmount || 0)))
  if (remaining <= 0) throw new Error('This cheque has no remaining balance to replace.')
  const number = String(input.number || '').trim()
  const bank = String(input.bank || '').trim()
  const issued = dateOf(input.issued)
  const expectedClearanceDate = String(input.expectedClearanceDate || '').slice(0, 10)
  if (!number) throw new Error('Enter the replacement cheque number.')
  if (!bank) throw new Error('Enter the replacement cheque bank.')
  requireDate(issued)
  requireDate(expectedClearanceDate)
  const accountRows = cheque.partyType === 'supplier' ? database.suppliers : database.customers
  const account = accountRows.find((entry) => entry.id === cheque.partyId && entry.active !== false)
  if (!account) throw new Error('The linked customer or supplier account could not be found.')
  const timestamp = now()
  const replacement = record('cheque', {
    direction: cheque.direction,
    partyType: cheque.partyType,
    partyId: cheque.partyId,
    party: account.name,
    amount: remaining,
    number,
    bank,
    issued,
    dueDate: expectedClearanceDate,
    expectedClearanceDate,
    sourceType: cheque.sourceType || 'manual',
    referenceId: cheque.referenceId || '',
    ...(cheque.appliedToBalance ? { appliedToBalance: true } : {}),
    replacedChequeId: cheque.id,
    paidOutsideChequeAmount: 0,
    outsideChequePayments: [],
    notes: String(input.notes || '').trim(),
    status: 'Pending',
    createdById: String(actor?._id || ''),
    createdByName: actor?.name || '',
  })
  const cancelled = {
    ...cheque,
    status: 'Cancelled',
    cancelledAt: timestamp,
    replacementChequeId: replacement.id,
    statusHistory: [...(cheque.statusHistory || []), {
      previousStatus: cheque.status || 'Pending',
      status: 'Cancelled',
      date: timestamp,
      userId: String(actor?._id || ''),
      userName: actor?.name || '',
      remarks: `Replaced by cheque ${number}; remaining amount Rs. ${remaining.toLocaleString()}.`,
    }],
  }
  const auditHistory = [
    ...database.auditHistory,
    record('audit', { type: 'cheque-replaced', referenceId: cheque.id, description: `Cheque ${cheque.number || cheque.id} cancelled and replaced by ${number} for Rs. ${remaining.toLocaleString()}.`, date: timestamp, userId: String(actor?._id || ''), userName: actor?.name || '' }),
  ]
  const next = { ...database, cheques: [replacement, ...database.cheques.map((entry) => entry.id === cheque.id ? cancelled : entry)], auditHistory }
  return { database: next, record: { ...replacement, replacedChequeId: cheque.id } }
}

export function settleAndReplaceCheque(database, input, actor = null) {
  if (!input.replacementCheque || typeof input.replacementCheque !== 'object') throw new Error('Enter details for the replacement cheque.')
  const settled = updateChequeStatus(database, input.chequeId, 'Paid by other method', { ...input, actor })
  if (settled.record.status === 'Paid by other method') throw new Error('A replacement cheque needs a remaining balance. Enter a smaller payment amount.')
  return replaceCheque(settled.database, { ...input.replacementCheque, chequeId: input.chequeId }, actor)
}

export function completeHeldOrder(database, input) {
  const released = releaseHeldOrder(database, input.heldId, 'completed')
  const held = released.record
  return createSale(released.database, {
    ...input,
    customerId: input.customerId || held.customerId,
    customer: input.customer || held.customer || '',
    items: input.items || held.items.map((item) => ({ ...item, quantity: Number(item.remainingQuantity ?? item.quantity) })),
    payments: input.payments || held.payments || {},
    discount: input.discount ?? held.discount ?? 0,
    cheque: input.cheque || held.cheque,
    cheques: input.cheques || held.cheques || [],
    paymentPromises: input.paymentPromises ?? held.paymentPromises ?? [],
    paymentDue: input.paymentDue || held.paymentDue || '',
    number: input.number,
  })
}

export function partialDeliverHeldOrder(database, input) {
  const held = database.heldOrders.find((entry) => entry.id === input.heldId)
  if (!held) throw new Error('Held order could not be found.')
  if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Choose at least one remaining quantity to deliver.')
  const deliveredItems = input.items.map((item) => {
    const original = held.items.find((entry) => (item.lineId && entry.lineId === item.lineId) || (item.productId && entry.productId === item.productId) || (item.code && entry.code === item.code))
    if (!original || original.isReturn) throw new Error('A delivery line does not match the held order.')
    const remaining = Number(original.remainingQuantity ?? original.quantity)
    const quantity = positiveQuantity(item.quantity)
    if (quantity > remaining) throw new Error(`Delivery quantity exceeds remaining quantity for ${original.name}.`)
    return { ...original, quantity, price: item.price ?? original.price ?? original.unitPrice }
  })
  const releasedQuantities = deliveredItems.reduce((map, item) => {
    map[item.productId] = (map[item.productId] || 0) + item.quantity
    return map
  }, {})
  const products = held.kind === 'quotation' ? database.products : database.products.map((product) => {
    const quantity = releasedQuantities[product.id] || 0
    return quantity ? { ...product, reservedQuantity: Math.max(0, Number(product.reservedQuantity || 0) - quantity) } : product
  })
  const remainingItems = held.items.map((item) => {
    const delivered = deliveredItems.find((entry) => (item.lineId && entry.lineId === item.lineId) || entry.productId === item.productId)
    if (!delivered) return item
    return { ...item, remainingQuantity: Number(item.remainingQuantity ?? item.quantity) - delivered.quantity }
  }).filter((item) => Number(item.remainingQuantity ?? item.quantity) > 0)
  const working = { ...database, products, heldOrders: remainingItems.length
    ? database.heldOrders.map((entry) => entry.id === held.id ? { ...entry, items: remainingItems, status: 'partial' } : entry)
    : database.heldOrders.filter((entry) => entry.id !== held.id) }
  const saleResult = createSale(working, {
    ...input,
    customerId: input.customerId || held.customerId,
    customer: input.customer || held.customer || '',
    items: deliveredItems,
    payments: input.payments || {},
    discount: input.discount ?? 0,
    cheque: input.cheque,
    cheques: input.cheques || [],
    paymentDue: input.paymentDue || '',
    number: input.number,
  })
  saleResult.database = { ...saleResult.database, auditHistory: addAudit(saleResult.database, 'held-order-partial', held.id, `Partial delivery from held order ${held.id}`) }
  return { database: saleResult.database, record: { sale: saleResult.record, heldOrder: remainingItems.length ? saleResult.database.heldOrders.find((entry) => entry.id === held.id) : null } }
}

export function recordFinanceEntry(database, input) {
  const amount = amountOf(input.amount)
  if (!amount) throw new Error('Finance amount must be greater than zero.')
  const type = String(input.type || 'expense')
  if (!['expense', 'drawing', 'family-drawing', 'capital', 'transfer'].includes(type)) throw new Error('Finance type must be expense, drawing, family-drawing, capital, or transfer.')
  if (type === 'expense' || type === 'drawing' || type === 'family-drawing') {
    const category = type === 'expense' ? (input.category || 'Other') : type === 'family-drawing' ? 'Family drawing' : 'Personal withdrawal'
    return recordExpense(database, { ...input, category, amount, method: input.method || 'cash' })
  }
  const entry = record('finance', {
    type,
    amount,
    date: dateOf(input.date),
    method: input.method || 'bank',
    fromAccount: input.fromAccount || '',
    toAccount: input.toAccount || '',
    description: input.description || '',
  })
  const next = { ...database, financeEntries: [entry, ...(database.financeEntries || [])], auditHistory: addAudit(database, 'finance', entry.id, `${type} recorded`) }
  return { database: next, record: entry }
}

export function bulkAccountRecovery(database, input) {
  if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('Add at least one recovery line.')
  const method = input.method || 'cash'
  if (!['cash', 'bank'].includes(method)) throw new Error('Bulk recovery must be cash or bank.')
  const seen = new Set()
  for (const item of input.items) {
    const accountId = item.accountId || item.customerId
    const account = database.customers.find((customer) => customer.id === accountId)
    if (!account) throw new Error('A recovery customer account could not be found.')
    if (seen.has(accountId)) throw new Error(`Duplicate recovery for ${account.name}.`)
    seen.add(accountId)
    const amount = amountOf(item.amount)
    if (amount <= 0) throw new Error(`Recovery for ${account.name} must be greater than zero.`)
    if (amount > Number(account.balance || 0) + 0.005) throw new Error(`Recovery for ${account.name} exceeds the outstanding balance.`)
  }
  let working = database
  const records = []
  for (const item of input.items) {
    const result = recordAccountPayment(working, {
      accountType: 'customer',
      accountId: item.accountId || item.customerId,
      amount: item.amount,
      method,
      date: input.date,
      note: item.note || `Bulk ${method} payment`,
    })
    working = result.database
    records.push(result.record)
  }
  working = { ...working, auditHistory: addAudit(working, 'bulk-recovery', records[0]?.id, `Bulk ${method} recovery of ${records.length} accounts`) }
  return { database: working, record: records }
}

export function createInstallmentPlan(database, input) {
  if (!input.customerId) throw new Error('Choose a customer for the installment plan.')
  const customer = database.customers.find((entry) => entry.id === input.customerId)
  if (!customer) throw new Error('The customer account could not be found.')
  const totalAmount = amountOf(input.totalAmount)
  if (totalAmount <= 0) throw new Error('Installment total must be greater than zero.')
  const installmentCount = positiveQuantity(input.installmentCount)
  if (installmentCount > 1200) throw new Error('Installment count cannot exceed 1200.')
  const amountEach = Math.round((totalAmount / installmentCount) * 100) / 100
  const startDate = dateOf(input.startDate || input.date)
  const schedule = Array.from({ length: installmentCount }, (_, index) => {
    const due = new Date(`${startDate}T00:00:00`)
    due.setMonth(due.getMonth() + index)
    return { installmentNumber: index + 1, dueDate: localDateString(due), amount: index === installmentCount - 1 ? Math.round((totalAmount - amountEach * (installmentCount - 1)) * 100) / 100 : amountEach, paid: 0, status: 'pending' }
  })
  const plan = record('installment', {
    customerId: customer.id,
    customer: customer.name,
    saleId: input.saleId || '',
    totalAmount,
    installmentCount,
    paidAmount: 0,
    schedule,
    status: 'active',
    date: startDate,
  })
  const next = { ...database, installments: [plan, ...(database.installments || [])], auditHistory: addAudit(database, 'installment', plan.id, `Installment plan created for ${customer.name}`) }
  return { database: next, record: plan }
}

export function receiveInstallmentPayment(database, input) {
  const plan = (database.installments || []).find((entry) => entry.id === input.installmentId)
  if (!plan) throw new Error('Installment plan could not be found.')
  if (plan.status === 'completed') throw new Error('This installment plan is already completed.')
  if (input.method && !['cash', 'bank'].includes(input.method)) throw new Error('Installments require a settled cash or bank payment.')
  const amount = amountOf(input.amount)
  if (!amount) throw new Error('Installment amount must be greater than zero.')
  if (amount > Number(plan.totalAmount) - Number(plan.paidAmount || 0) + 0.005) throw new Error('Installment payment exceeds the remaining balance.')
  let remaining = amount
  const schedule = plan.schedule.map((row) => {
    if (!remaining || row.status === 'paid') return row
    const due = Math.max(0, Number(row.amount) - Number(row.paid || 0))
    const applied = Math.min(due, remaining)
    remaining -= applied
    const paid = Number(row.paid || 0) + applied
    return { ...row, paid, status: paid + 0.005 >= Number(row.amount) ? 'paid' : 'partial' }
  })
  const paidAmount = Number(plan.paidAmount || 0) + amount
  const updated = { ...plan, schedule, paidAmount, status: paidAmount + 0.005 >= Number(plan.totalAmount) ? 'completed' : 'active' }
  const paymentResult = recordAccountPayment(database, {
    accountType: 'customer',
    accountId: plan.customerId,
    amount,
    method: input.method || 'cash',
    date: input.date,
    note: `Installment ${plan.id}`,
    referenceId: plan.id,
  })
  const next = { ...paymentResult.database, installments: (paymentResult.database.installments || []).map((entry) => entry.id === plan.id ? updated : entry) }
  return { database: next, record: updated }
}

export function updateProductDetails(database, input) {
  const product = database.products.find((entry) => entry.id === input.productId)
  if (!product) throw new Error('Product could not be found.')
  if (input.expectedProductToken != null && input.expectedProductToken !== productEditToken(product)) throw new Error('Stock changed while you were editing. Close and reopen the editor.')
  if (input.expectedStockQuantity != null && Number(input.expectedStockQuantity) !== Number(product.stockQuantity || 0)) throw new Error('Stock changed while you were editing. Refresh and try again.')
  if (input.active === false && (Number(product.reservedQuantity || 0) > 0 || Number(product.defectiveQuantity || 0) > 0)) throw new Error('Resolve held reservations and defective or quarantined units before archiving this product.')
  if (input.name != null && !String(input.name).trim()) throw new Error('Product name is required.')
  const salePrice = input.salePrice == null ? product.salePrice : amountOf(input.salePrice)
  const averageCost = input.averageCost == null ? product.averageCost : amountOf(input.averageCost)
  let working = database
  if (input.stockQuantity != null) {
    const target = nonnegativeWholeQuantity(input.stockQuantity)
    const delta = target - Number(product.stockQuantity || 0)
    if (delta) working = adjustStock(database, { productId: product.id, quantity: Math.abs(delta), direction: delta > 0 ? 'add' : 'remove', reason: 'Stock edited from Stock & products' }).database
  }
  const current = working.products.find((entry) => entry.id === product.id)
  const updated = {
    ...current,
    name: input.name == null ? product.name : String(input.name).trim(),
    code: input.code == null ? product.code : String(input.code).trim(),
    ...((input.article ?? input.code) != null ? { code: String(input.article ?? input.code).trim(), article: String(input.article ?? input.code).trim(), articleName: String(input.article ?? input.code).trim(), articleNumber: String(input.article ?? input.code).trim() } : {}),
    ...(input.name != null ? { productName: String(input.name).trim() } : {}),
    brandName: input.brandName == null ? product.brandName : String(input.brandName).trim(),
    season: input.season == null ? product.season : String(input.season).trim(),
    rackLocation: input.rackLocation == null ? product.rackLocation : String(input.rackLocation).trim(),
    salePrice,
    averageCost,
    ...(input.productType === 'tan' ? (() => {
      const metersPerTan = amountOf(input.metersPerTan)
      if (metersPerTan <= 0) throw new Error('Tan length must be greater than zero meters per Tan.')
      const buyPricePerMeter = amountOf(input.buyPricePerMeter)
      const salePricePerMeter = amountOf(input.salePricePerMeter)
      return { productType: 'tan', tanType: input.tanType == null ? product.tanType || '' : String(input.tanType).trim(), metersPerTan, buyPricePerMeter, salePricePerMeter }
    })() : input.productType === 'suit' ? { productType: 'suit', tanType: '', metersPerTan: undefined, buyPricePerMeter: undefined, salePricePerMeter: undefined } : product.productType === 'tan' && Number(product.metersPerTan) > 0 ? { salePricePerMeter: Number(salePrice || 0) / Number(product.metersPerTan), buyPricePerMeter: Number(averageCost || 0) / Number(product.metersPerTan) } : {}),
    labels: input.labels == null ? product.labels || [] : input.labels,
    active: input.active == null ? product.active : Boolean(input.active),
    archivedAt: input.active === false ? (product.archivedAt || now()) : input.active === true ? null : product.archivedAt,
    size: input.size == null ? product.size : String(input.size).trim(),
    color: input.color == null ? product.color : String(input.color).trim(),
  }
  const next = { ...working, products: working.products.map((entry) => entry.id === product.id ? updated : entry), auditHistory: addAudit(working, 'product-update', product.id, `Product ${updated.name} updated`) }
  return { database: next, record: updated }
}

export function updateAccountDetails(database, input) {
  const key = input.accountType === 'supplier' ? 'suppliers' : 'customers'
  const account = database[key].find((entry) => entry.id === input.accountId)
  if (!account) throw new Error(`The ${input.accountType || 'customer'} account could not be found.`)
  const supplierCode = input.accountType === 'supplier' && input.supplierCode != null ? String(input.supplierCode).trim().toUpperCase() : account.supplierCode
  if (input.accountType === 'supplier' && supplierCode && database.suppliers.some((entry) => entry.id !== account.id && String(entry.supplierCode || '').trim().toUpperCase() === supplierCode)) throw new Error('A supplier with this code already exists.')
  if (input.name != null && !String(input.name).trim()) throw new Error('Account name is required.')
  if (input.accountType === 'customer' && input.name != null && database.customers.some((entry) => entry.id !== account.id && entry.active !== false && entry.name.trim().toLowerCase() === String(input.name).trim().toLowerCase())) throw new Error('A customer with this name already exists.')
  const balance = input.accountType === 'supplier' && input.balance != null ? Number(input.balance) : Number(account.balance ?? account.openingBalance ?? 0)
  if (!Number.isFinite(balance)) throw new Error('Balance must be a valid amount.')
  const previousBalance = Number(account.balance ?? account.openingBalance ?? 0)
  const updated = {
    ...account,
    ...(input.accountType === 'supplier' && input.balance != null ? { balance, openingBalance: Number(account.openingBalance || 0) + balance - previousBalance } : {}),
    name: input.name == null ? account.name : String(input.name).trim(),
    ...(input.accountType === 'supplier' ? { supplierCode } : {}),
    phone: input.phone == null ? account.phone : String(input.phone).trim(),
    address: input.address == null ? account.address : String(input.address).trim(),
    city: input.city == null ? account.city : String(input.city).trim(),
    email: input.email == null ? account.email : String(input.email).trim(),
    notes: input.notes == null ? account.notes : String(input.notes).trim(),
    active: input.active == null ? account.active : Boolean(input.active),
  }
  const next = { ...database, [key]: database[key].map((entry) => entry.id === account.id ? updated : entry), auditHistory: addAudit(database, `${input.accountType || 'customer'}-update`, account.id, `${updated.name} details updated`) }
  return { database: next, record: updated }
}

export function deleteCustomer(database, customerId, { hasNotifications = false } = {}) {
  const customer = database.customers.find((entry) => entry.id === customerId)
  if (!customer) throw new Error('Customer could not be found.')
  const referenced = hasNotifications
    || database.sales.some((entry) => entry.customerId === customerId)
    || database.payments.some((entry) => entry.customerId === customerId)
    || database.returns.some((entry) => entry.customerId === customerId)
    || database.cheques.some((entry) => entry.partyType === 'customer' && entry.partyId === customerId)
    || database.installments.some((entry) => entry.customerId === customerId)
    || (database.accountAdjustments || []).some((entry) => entry.customerId === customerId)
    || database.heldOrders.some((entry) => entry.customerId === customerId)
    || database.auditHistory.some((entry) => entry.referenceId === customerId)
  if (referenced || Number(customer.balance || 0) !== 0) {
    const archived = { ...customer, active: false }
    return { database: { ...database, customers: database.customers.map((entry) => entry.id === customerId ? archived : entry), auditHistory: addAudit(database, 'customer-deactivate', customerId, `Customer ${customer.name} deactivated; linked history retained`) }, record: { ...archived, deactivated: true } }
  }
  return { database: { ...database, customers: database.customers.filter((entry) => entry.id !== customerId), auditHistory: addAudit(database, 'customer-delete', customerId, `Customer ${customer.name} deleted`) }, record: { id: customerId, deleted: true } }
}

export function deleteSupplier(database, supplierId) {
  const supplier = database.suppliers.find((entry) => entry.id === supplierId)
  if (!supplier) throw new Error('Supplier could not be found.')
  if (Number(supplier.balance || 0) !== 0) throw new Error('Settle the supplier balance before deleting this supplier.')
  const linked = (database.purchases || []).some((entry) => entry.supplierId === supplierId)
    || (database.products || []).some((entry) => entry.supplierId === supplierId)
    || (database.payments || []).some((entry) => entry.supplierId === supplierId)
    || (database.supplierReturns || []).some((entry) => entry.supplierId === supplierId)
    || (database.claims || []).some((entry) => entry.supplierId === supplierId)
    || (database.cheques || []).some((entry) => entry.supplierId === supplierId || (entry.partyType === 'supplier' && entry.partyId === supplierId))
  if (linked) throw new Error('This supplier has linked transactions or stock and cannot be deleted.')
  return { database: { ...database, suppliers: database.suppliers.filter((entry) => entry.id !== supplierId), auditHistory: addAudit(database, 'supplier-delete', supplierId, `Supplier ${supplier.name} deleted`) }, record: { id: supplierId, deleted: true } }
}

export function updateSaleReceiptDetails(database, input) {
  const sale = database.sales.find((entry) => entry.id === input.saleId)
  if (!sale) throw new Error('Sale could not be found.')
  const paymentDue = input.paymentDue == null ? sale.paymentDue || '' : String(input.paymentDue).trim()
  if (paymentDue && !/^\d{4}-\d{2}-\d{2}$/.test(paymentDue)) throw new Error('Enter a valid payment due date.')
  const updated = {
    ...sale,
    padInvoiceNumber: input.padInvoiceNumber == null ? sale.padInvoiceNumber : String(input.padInvoiceNumber).trim(),
    customerPhone: input.customerPhone == null ? sale.customerPhone : String(input.customerPhone).trim(),
    customerAddress: input.customerAddress == null ? sale.customerAddress : String(input.customerAddress).trim(),
    paymentDue,
  }
  return { database: { ...database, sales: database.sales.map((entry) => entry.id === sale.id ? updated : entry), auditHistory: addAudit(database, 'sale-receipt-update', sale.id, `Receipt details updated for ${sale.number}`) }, record: updated }
}

export function deleteSale(database, saleId) {
  const sale = database.sales.find((entry) => entry.id === saleId)
  if (!sale) throw new Error('Sale could not be found.')
  if (database.returns.some((entry) => entry.saleId === saleId || entry.adjustmentSaleId === saleId)) {
    throw new Error('A sale linked to returns cannot be deleted.')
  }
  const linkedCheques = database.cheques.filter((entry) => entry.sourceType === 'sale' && entry.referenceId === saleId)
  if (linkedCheques.some((entry) => entry.status !== 'Pending')) {
    throw new Error('A sale with non-pending cheques cannot be deleted.')
  }
  let products = database.products.map((product) => {
    const sold = (sale.items || []).filter((item) => !item.isReturn && item.productId === product.id).reduce((sum, item) => sum + Number(item.quantity || 0), 0)
    return sold ? { ...product, stockQuantity: Number(product.stockQuantity || 0) + sold } : product
  })
  let customers = database.customers
  if (sale.customerId && Number(sale.due || 0) > 0) {
    customers = updateBalance(customers, sale.customerId, -Number(sale.due))
  }
  return {
    database: {
      ...database,
      products,
      customers,
      sales: database.sales.filter((entry) => entry.id !== saleId),
      payments: database.payments.filter((entry) => entry.referenceId !== saleId),
      cheques: database.cheques.filter((entry) => !(entry.sourceType === 'sale' && entry.referenceId === saleId)),
      stockMovements: database.stockMovements.filter((entry) => !(entry.type === 'sale' && entry.referenceId === saleId)),
      auditHistory: addAudit(database, 'sale-delete', saleId, `Sale ${sale.number || saleId} deleted`),
    },
    record: sale,
  }
}

export function updateSaleBill(database, input) {
  const sale = database.sales.find((entry) => entry.id === input.saleId)
  if (!sale) throw new Error('Sale could not be found.')
  const hasReturns = (sale.items || []).some((item) => item.isReturn || item.originalSaleId) || database.returns.some((entry) => entry.saleId === sale.id || entry.adjustmentSaleId === sale.id)
  if (hasReturns) {
    if (input.customerId !== undefined && input.customerId !== sale.customerId) throw new Error('Keep the original customer on a bill with linked returns.')
    const submitted = input.items || []
    const unchanged = submitted.length === sale.items.length && sale.items.every((item, index) => {
      const row = submitted[index]
      return row && row.lineId === item.lineId && Number(row.quantity) === Number(item.quantity)
        && Number(row.price) === Number(item.price ?? item.unitPrice)
    })
    if (!unchanged || Number(input.discount ?? sale.discount ?? 0) !== Number(sale.discount || 0)) {
      throw new Error('This bill has linked returns. You can change its payment method, but keep its items, quantities, rates and discount unchanged.')
    }
  }
  if (!sale.payments || !['paid', 'credit'].includes(sale.status)) throw new Error('This bill has incomplete payment history and cannot be edited safely.')
  const originalItems = sale.items || []
  if (!originalItems.length) throw new Error('This bill has no saved items to reconcile safely.')
  if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('A bill must keep at least one item. Add an item before saving.')
  const movements = database.stockMovements.filter((entry) => entry.type === 'sale' && entry.referenceId === sale.id)
  if (!hasReturns && movements.length !== originalItems.length) throw new Error('This bill has incomplete stock movement history and cannot be edited safely.')
  if (!hasReturns && movements.some((movement, index) => movement.productId !== originalItems[index].productId)) throw new Error('This bill has mismatched stock movement history and cannot be edited safely.')
  const itemByLine = new Map(originalItems.map((item) => [item.lineId, item]))
  if (itemByLine.size !== originalItems.length) throw new Error('This bill has duplicate item line history and cannot be edited safely.')
  const retainedLineIds = new Set()
  const items = hasReturns ? originalItems : input.items.map((submitted) => {
    const lineId = String(submitted.lineId || '').trim()
    const quantity = positiveQuantity(submitted.quantity)
    const price = amountOf(submitted.price)
    if (lineId) {
      const original = itemByLine.get(lineId)
      if (!original || retainedLineIds.has(lineId)) throw new Error('Bill items must use unique saved item lines.')
      retainedLineIds.add(lineId)
      const tan = original.productType === 'tan'
      return { ...original, quantity, price, unitPrice: price, lineTotal: quantity * (tan ? Number(original.metersPerTan) : 1) * price }
    }
    const product = getProduct(database.products, { productId: submitted.productId })
    return {
      lineId: makeId('line'),
      productId: product.id,
      code: product.code ?? '',
      name: product.name,
      productType: product.productType === 'tan' ? 'tan' : 'suit',
      tanType: product.tanType || '',
      batchNumber: product.batchNumber || '',
      metersPerTan: product.productType === 'tan' ? Number(product.metersPerTan) : undefined,
      quantity,
      price,
      unitPrice: price,
      unitCostAtSale: Number(product.averageCost || 0),
      lineTotal: quantity * (product.productType === 'tan' ? Number(product.metersPerTan) : 1) * price,
    }
  })
  const subtotal = hasReturns ? sale.subtotal : items.reduce((sum, item) => sum + item.lineTotal, 0)
  const discount = amountOf(input.discount ?? sale.discount ?? 0)
  if (discount > subtotal) throw new Error('Discount cannot exceed the subtotal.')
  const total = hasReturns ? sale.total : subtotal - discount
  const paymentInput = input.payments ?? sale.payments
  const cash = amountOf(paymentInput?.cash ?? 0)
  const bank = amountOf(paymentInput?.bankTransfer ?? paymentInput?.bank ?? 0)
  const cheque = amountOf(paymentInput?.cheque ?? 0)
  if (cash + bank + cheque > total + 0.005) throw new Error('The edited total cannot be less than payments already recorded.')
  const requestedCustomerId = input.customerId === undefined ? sale.customerId : input.customerId
  const customerId = !requestedCustomerId || requestedCustomerId === 'walk-in' ? null : String(requestedCustomerId)
  const customer = customerId ? database.customers.find((entry) => entry.id === customerId) : null
  if (customerId && !customer) throw new Error('The selected customer could not be found. Refresh the customer list and try again.')
  const linkedCheques = database.cheques.filter((entry) => entry.sourceType === 'sale' && entry.referenceId === sale.id)
  const activeCheques = linkedCheques.filter((entry) => entry.status !== 'Cancelled')
  const paymentSplitChanged = cash !== amountOf(sale.payments?.cash) || bank !== amountOf(sale.payments?.bank ?? sale.payments?.bankTransfer) || cheque !== amountOf(sale.payments?.cheque)
  if (input.payments && activeCheques.length > 1 && paymentSplitChanged) throw new Error('This bill has multiple linked cheques; update those through the cheque register.')
  const activeCheque = activeCheques[0]
  const chequeInput = input.cheque || paymentInput?.chequeDetails || {}
  const chequeInfoChanged = activeCheques.length === 1 && activeCheque && cheque > 0 && (
    Number(activeCheque.amount || 0) !== cheque
    || String(activeCheque.number || '') !== String(chequeInput.chequeNumber ?? chequeInput.number ?? activeCheque.number ?? '')
    || String(activeCheque.bank || '') !== String(chequeInput.bankName ?? chequeInput.bank ?? activeCheque.bank ?? '')
    || String(activeCheque.issued || '') !== String(chequeInput.chequeDate ?? chequeInput.issued ?? activeCheque.issued ?? '')
    || String(activeCheque.expectedClearanceDate || '') !== String(chequeInput.dueDate ?? chequeInput.expectedClearanceDate ?? activeCheque.expectedClearanceDate ?? '')
  )
  const chequeIsSettled = activeCheque && !['Pending', 'Deposited / Presented', 'Under Clearing', 'Rescheduled'].includes(activeCheque.status)
  if (input.payments && chequeIsSettled && (chequeInfoChanged || paymentSplitChanged)) {
    throw new Error('This bill has a cleared or resolved cheque; its payment split cannot be changed safely.')
  }
  if (chequeInfoChanged && activeCheque && activeCheque.status !== 'Pending') throw new Error('Only a pending cheque can be changed while editing a bill.')
  const due = Math.max(0, total - cash - bank)
  const clearedChequeAmount = linkedCheques.filter((entry) => entry.appliedToBalance).reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const previousDue = sale.due != null ? Number(sale.due) : Math.max(0, Number(sale.total || 0) - amountOf(sale.payments?.cash) - amountOf(sale.payments?.bank ?? sale.payments?.bankTransfer))
  const previousCustomerDue = Math.max(0, previousDue - clearedChequeAmount)
  const currentCustomerDue = Math.max(0, due - clearedChequeAmount)
  if (due > 0 && !customerId) throw new Error('A bill with unpaid balance needs a customer.')
  const editedPromises = validatePaymentPromises(input.paymentPromises ?? sale.paymentPromises, { customerId, customers: database.customers, due })
  const oldByProduct = new Map()
  const newByProduct = new Map()
  for (const item of originalItems) oldByProduct.set(item.productId, (oldByProduct.get(item.productId) || 0) + Number(item.quantity || 0))
  for (const item of items) newByProduct.set(item.productId, (newByProduct.get(item.productId) || 0) + item.quantity)
  for (const [productId, quantity] of (hasReturns ? [] : newByProduct)) {
    const product = database.products.find((entry) => entry.id === productId)
    if (!product) throw new Error('A bill product could not be found.')
    const additionalQuantity = quantity - (oldByProduct.get(productId) || 0)
    if (additionalQuantity > 0 && Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0) < additionalQuantity) throw new Error(`Not enough available stock for ${product.name}.`)
  }
  const products = database.products.map((product) => ({ ...product, stockQuantity: Number(product.stockQuantity || 0) + (oldByProduct.get(product.id) || 0) - (newByProduct.get(product.id) || 0) }))
  const updated = {
    ...sale,
    customerId,
    customer: customer?.name || '',
    paymentPromises: editedPromises.map((promise, index) => ({ ...promise, id: sale.paymentPromises?.[index]?.id || makeId('promise'), customerId, status: 'scheduled' })),
    items,
    subtotal,
    discount,
    total,
    due,
    paid: cash + bank,
    payments: {
      ...sale.payments,
      cash,
      bank,
      cheque,
      chequeDetails: cheque > 0 ? (activeCheques.length > 1 ? sale.payments?.chequeDetails || null : {
        ...(sale.payments?.chequeDetails || {}),
        chequeNumber: String(chequeInput.chequeNumber ?? chequeInput.number ?? activeCheque?.number ?? '').trim(),
        bankName: String(chequeInput.bankName ?? chequeInput.bank ?? activeCheque?.bank ?? '').trim(),
        chequeDate: String(chequeInput.chequeDate ?? chequeInput.issued ?? activeCheque?.issued ?? sale.date ?? '').slice(0, 10),
        dueDate: String(chequeInput.dueDate ?? chequeInput.expectedClearanceDate ?? activeCheque?.expectedClearanceDate ?? '').slice(0, 10),
        amount: cheque,
        status: activeCheque?.status || 'Pending',
      }) : null,
    },
    cheque: cheque > 0 ? (activeCheques.length > 1 ? sale.cheque || null : {
      ...(sale.cheque || {}),
      ...chequeInput,
      chequeNumber: String(chequeInput.chequeNumber ?? chequeInput.number ?? activeCheque?.number ?? '').trim(),
      bankName: String(chequeInput.bankName ?? chequeInput.bank ?? activeCheque?.bank ?? '').trim(),
      chequeDate: String(chequeInput.chequeDate ?? chequeInput.issued ?? activeCheque?.issued ?? sale.date ?? '').slice(0, 10),
      dueDate: String(chequeInput.dueDate ?? chequeInput.expectedClearanceDate ?? activeCheque?.expectedClearanceDate ?? '').slice(0, 10),
      amount: cheque,
      status: activeCheque?.status || 'Pending',
    }) : null,
    bankDetails: bank > 0 ? {
      bankName: String(input.bankDetails?.bankName ?? sale.bankDetails?.bankName ?? '').trim(),
      accountNumber: String(input.bankDetails?.accountNumber ?? sale.bankDetails?.accountNumber ?? '').trim(),
      amount: bank,
    } : null,
    status: due > 0 ? 'credit' : 'paid',
    padInvoiceNumber: input.padInvoiceNumber == null ? sale.padInvoiceNumber || '' : String(input.padInvoiceNumber).trim(),
    customerPhone: input.customerPhone == null ? sale.customerPhone || '' : String(input.customerPhone).trim(),
    customerAddress: input.customerAddress == null ? sale.customerAddress || '' : String(input.customerAddress).trim(),
  }
  const movementByLine = new Map(originalItems.map((item, index) => [item.lineId, movements[index]]))
  const retainedMovements = database.stockMovements.filter((movement) => movement.type !== 'sale' || movement.referenceId !== sale.id)
  const updatedMovements = items.map((item) => {
    const originalMovement = movementByLine.get(item.lineId)
    if (originalMovement) return { ...originalMovement, productId: item.productId, quantity: -item.quantity }
    return record('move', { productId: item.productId, type: 'sale', quantity: -item.quantity, referenceId: sale.id, date: sale.date, note: sale.number || 'Sale' })
  })
  let customers = database.customers
  if (sale.customerId === customerId) {
    if (customerId) customers = updateBalance(customers, customerId, currentCustomerDue - previousCustomerDue)
  } else {
    if (sale.customerId) customers = updateBalance(customers, sale.customerId, -previousCustomerDue)
    if (customerId) customers = updateBalance(customers, customerId, currentCustomerDue)
  }
  let payments = database.payments
  if (sale.customerId !== customerId) {
    payments = payments.map((entry) => entry.referenceId === sale.id && entry.customerId === sale.customerId
      ? { ...entry, customerId }
      : entry)
  }
  if (input.payments) {
    for (const [method, amount] of [['cash', cash], ['bank', bank]]) {
      const linked = payments.filter((entry) => entry.type === 'customer-payment' && entry.referenceId === sale.id && entry.method === method)
      const keepId = linked[0]?.id
      payments = payments.map((entry) => entry.type === 'customer-payment' && entry.referenceId === sale.id && entry.method === method
        ? { ...entry, amount: entry.id === keepId ? amount : 0, ...(method === 'bank' ? { bankDetails: updated.bankDetails } : {}) }
        : entry)
      if (!linked.length && amount > 0) payments = addPayment({ ...database, payments }, { type: 'customer-payment', method, amount, ...(method === 'bank' ? { bankDetails: updated.bankDetails } : {}), customerId, referenceId: sale.id, date: sale.date })
    }
  }
  let cheques = database.cheques
  if (sale.customerId !== customerId) {
    cheques = cheques.map((entry) => entry.sourceType === 'sale' && entry.referenceId === sale.id && entry.partyId === sale.customerId
      ? { ...entry, partyId: customerId, party: customer?.name || '' }
      : entry)
  }
  if (input.payments && activeCheques.length === 1 && activeCheque && cheque > 0) {
    cheques = cheques.map((entry) => entry.id === activeCheque.id ? {
      ...entry,
      amount: cheque,
      number: String(chequeInput.chequeNumber ?? chequeInput.number ?? entry.number ?? '').trim(),
      bank: String(chequeInput.bankName ?? chequeInput.bank ?? entry.bank ?? '').trim(),
      issued: String(chequeInput.chequeDate ?? chequeInput.issued ?? entry.issued ?? sale.date).slice(0, 10),
      expectedClearanceDate: String(chequeInput.dueDate ?? chequeInput.expectedClearanceDate ?? entry.expectedClearanceDate ?? '').slice(0, 10),
    } : entry)
  } else if (input.payments && activeCheques.length === 1 && activeCheque && cheque === 0) {
    const timestamp = now()
    cheques = cheques.map((entry) => entry.id === activeCheque.id ? { ...entry, amount: 0, status: 'Cancelled', cancelledAt: timestamp, statusHistory: [...(entry.statusHistory || []), { status: 'Cancelled', date: timestamp, remarks: 'Cheque removed while editing sale bill' }] } : entry)
  } else if (input.payments && activeCheques.length === 0 && cheque > 0) {
    cheques = [record('cheque', {
      direction: 'received', partyType: 'customer', partyId: customerId, party: customer?.name || '', amount: cheque,
      issued: String(chequeInput.chequeDate ?? chequeInput.issued ?? sale.date).slice(0, 10),
      bank: String(chequeInput.bankName ?? chequeInput.bank ?? '').trim(), number: String(chequeInput.chequeNumber ?? chequeInput.number ?? '').trim(),
      expectedClearanceDate: String(chequeInput.dueDate ?? chequeInput.expectedClearanceDate ?? '').slice(0, 10), sourceType: 'sale', referenceId: sale.id, status: 'Pending',
    }), ...cheques]
  }
  const next = { ...database, sales: database.sales.map((entry) => entry.id === sale.id ? updated : entry), products: hasReturns ? database.products : products, customers, payments, cheques, stockMovements: hasReturns ? database.stockMovements : [...retainedMovements, ...updatedMovements], auditHistory: addAudit(database, 'sale-bill-update', sale.id, `Bill ${sale.number} items, quantities, rates, customer or payment split updated`) }
  return { database: next, record: updated }
}

export function nextDocumentNumber(database, key, prefix) {
  const value = Number(database.counters?.[key] || 0) + 1
  return `${prefix}-${String(value).padStart(4, '0')}`
}

export function filterByDateRange(rows, from, to) {
  return rows.filter((entry) => {
    const date = String(entry.date || '').slice(0, 10)
    if (from && date < from) return false
    if (to && date > to) return false
    return true
  })
}

export function searchSales(database, query = '') {
  const needle = String(query).trim().toLowerCase()
  if (!needle) return database.sales
  return database.sales.filter((sale) => {
    const haystack = [sale.number, sale.padInvoiceNumber, sale.customer, sale.customerPhone, sale.id, ...(sale.items || []).map((item) => item.code), ...(sale.items || []).map((item) => item.name)].join(' ').toLowerCase()
    return haystack.includes(needle)
  })
}

export function buildThermalInvoice(database, saleId) {
  const sale = database.sales.find((entry) => entry.id === saleId)
  if (!sale) throw new Error('Sale could not be found.')
  const settings = database.settings || {}
  const customer = database.customers.find((entry) => entry.id === sale.customerId)
  return {
    shopName: settings.shopName || 'KataSys',
    receiptFooter: settings.receiptFooter || 'Thank you',
    sale,
    cheques: database.cheques.filter((entry) => entry.referenceId === sale.id),
    customer: { ...(customer || { name: sale.customer }), name: sale.customer || customer?.name || '', phone: sale.customerPhone || customer?.phone || '', address: sale.customerAddress || customer?.address || '' },
    reprint: true,
  }
}

export function periodBounds(period, date = localDateString()) {
  const current = new Date(`${date}T00:00:00`)
  if (period === 'weekly') {
    const start = new Date(current)
    start.setDate(current.getDate() - 6)
    return { from: localDateString(start), to: date }
  }
  if (period === 'monthly') {
    const start = new Date(current.getFullYear(), current.getMonth(), 1)
    return { from: localDateString(start), to: date }
  }
  return { from: date, to: date }
}

export function calculateReports(database, { from, to, period } = {}) {
  const bounds = from || to ? { from: from || '', to: to || '' } : periodBounds(period || 'daily')
  const sales = filterByDateRange(database.sales, bounds.from, bounds.to)
  const purchases = filterByDateRange(database.purchases, bounds.from, bounds.to)
  const expenses = filterByDateRange(database.expenses, bounds.from, bounds.to)
  const payments = filterByDateRange(database.payments, bounds.from, bounds.to)
  const subset = { ...financialPeriodDatabase(database, bounds.from, bounds.to), purchases, expenses, payments }
  return {
    period: period || 'custom',
    from: bounds.from,
    to: bounds.to,
    totals: calculateBusinessTotals(subset),
    salesCount: sales.length,
    purchaseCount: purchases.length,
    cashCollected: payments.filter((entry) => entry.method === 'cash' && entry.type === 'customer-payment').reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
    bankCollected: payments.filter((entry) => entry.method === 'bank' && entry.type === 'customer-payment').reduce((sum, entry) => sum + Number(entry.amount || 0), 0),
  }
}

export function stockAudit(database) {
  return database.products.map((product) => ({
    id: product.id,
    name: product.name,
    code: product.code,
    batchNumber: product.batchNumber || '',
    purchaseId: product.purchaseId || '',
    rackLocation: product.rackLocation || '',
    available: Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0),
    reserved: Number(product.reservedQuantity || 0),
    defective: Number(product.defectiveQuantity || 0),
    stockQuantity: Number(product.stockQuantity || 0),
    averageCost: Number(product.averageCost || 0),
    salePrice: Number(product.salePrice || 0),
    stockValue: Math.max(0, Number(product.stockQuantity || 0) - Number(product.reservedQuantity || 0)) * Number(product.averageCost || 0),
  }))
}

export function accountAudit(database) {
  return {
    customers: database.customers.map((account) => ({ ...calculateAccountLedger(database, 'customer', account.id), id: account.id, name: account.name, storedBalance: Number(account.balance || 0) })),
    suppliers: database.suppliers.map((account) => ({ ...calculateAccountLedger(database, 'supplier', account.id), id: account.id, name: account.name, storedBalance: Number(account.balance || 0) })),
  }
}

export function supplierStatement(database, supplierId) {
  const supplier = database.suppliers.find((entry) => entry.id === supplierId)
  if (!supplier) throw new Error('Supplier could not be found.')
  const ledger = calculateAccountLedger(database, 'supplier', supplierId)
  return {
    supplier,
    ledger,
    stock: database.products.filter((product) => product.supplierId === supplierId),
    purchases: database.purchases.filter((entry) => entry.supplierId === supplierId),
    payments: database.payments.filter((entry) => entry.supplierId === supplierId),
    cheques: database.cheques.filter((entry) => entry.partyId === supplierId),
    pendingCheques: database.cheques.filter((entry) => entry.partyId === supplierId && entry.status === 'Pending'),
    clearedCheques: database.cheques.filter((entry) => entry.partyId === supplierId && entry.status === 'Cleared'),
    returns: database.supplierReturns.filter((entry) => entry.supplierId === supplierId),
  }
}

export function customerStatement(database, customerId) {
  const customer = database.customers.find((entry) => entry.id === customerId)
  if (!customer) throw new Error('Customer could not be found.')
  return {
    customer,
    ledger: calculateAccountLedger(database, 'customer', customerId),
    sales: database.sales.filter((entry) => entry.customerId === customerId),
    payments: database.payments.filter((entry) => entry.customerId === customerId),
    accountAdjustments: (database.accountAdjustments || []).filter((entry) => entry.customerId === customerId),
    returns: database.returns.filter((entry) => entry.customerId === customerId),
    cheques: database.cheques.filter((entry) => entry.partyId === customerId),
    installments: (database.installments || []).filter((entry) => entry.customerId === customerId),
  }
}

export function bankSummary(database, date) {
  const sameDate = (entry) => !date || entry.date === date
  const bankIn = database.payments.filter((entry) => sameDate(entry) && entry.type === 'customer-payment' && (entry.method === 'bank' || entry.method === 'cheque-cleared')).reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const bankOut = database.payments.filter((entry) => sameDate(entry) && entry.type === 'supplier-payment' && (entry.method === 'bank' || entry.method === 'cheque-cleared')).reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const transfers = (database.financeEntries || []).filter((entry) => sameDate(entry) && entry.type === 'transfer').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  const capital = (database.financeEntries || []).filter((entry) => sameDate(entry) && entry.type === 'capital').reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
  return { date: date || 'all', bankIn, bankOut, transfers, capital, netBank: bankIn + capital - bankOut - transfers }
}

// ---------------------------------------------------------------------------
// Purchase orders: goods asked for but not yet in the shop.
//
// An order is a record of intent, so on its own it owes the supplier nothing and touches no
// stock. Two things can happen to it. Money paid up front goes through the ordinary supplier
// payment, so the drawer, the bank and the cheque register all see it exactly as they would
// any other payment. Goods that arrive go through receivePurchase, the same path the Receive
// stock screen uses, so the batch number, the supplier's due, the stock and the stock
// movements are all written once by the code that already owns them.
// ---------------------------------------------------------------------------

const orderLineTotal = (item) => (Number(item.orderedQty) || 0) * (Number(item.unitPrice) || 0)
const orderLineSettled = (item) => Number(item.receivedQty || 0) + Number(item.damagedQty || 0)

function purchaseOrderLines(database, items, previous = []) {
  if (!Array.isArray(items) || items.length === 0) throw new Error('Add at least one item to the purchase order.')
  const byLine = new Map(previous.map((item) => [item.lineId, item]))
  const lines = items.map((item) => {
    const existingLine = item.lineId ? byLine.get(item.lineId) : null
    if (item.lineId && previous.length && !existingLine) throw new Error('An item on this order could not be found.')
    const orderedQty = positiveQuantity(item.orderedQty ?? item.quantity)
    const product = item.productId ? database.products.find((entry) => entry.id === item.productId) : null
    if (item.productId && !product) throw new Error('A product on this order could not be found.')
    const productName = String(item.productName ?? product?.name ?? existingLine?.productName ?? '').trim()
    if (!productName) throw new Error('Every order line needs an item name.')
    // Goods already in the shop cannot be un-ordered: the ordered quantity may only be
    // lowered as far as what has already arrived against that line.
    if (existingLine && orderedQty < orderLineSettled(existingLine)) {
      throw new Error(`${productName} already has ${orderLineSettled(existingLine)} received or damaged, so it cannot be ordered down to ${orderedQty}.`)
    }
    return {
      lineId: existingLine?.lineId || item.lineId || makeId('order-line'),
      productId: product?.id || existingLine?.productId || null,
      productName,
      code: String(item.code ?? item.articleNumber ?? product?.code ?? existingLine?.code ?? '').trim(),
      brandName: String(item.brandName ?? product?.brandName ?? existingLine?.brandName ?? '').trim(),
      productType: item.productType || product?.productType || existingLine?.productType || 'suit',
      tanType: item.tanType || product?.tanType || existingLine?.tanType || '',
      unit: String(item.unit || existingLine?.unit || 'Thaan').trim(),
      unitPrice: amountOf(item.unitPrice ?? item.cost ?? existingLine?.unitPrice ?? 0),
      salePrice: amountOf(item.salePrice ?? product?.salePrice ?? existingLine?.salePrice ?? 0),
      // Receiving builds the stock product out of these, so an order has to carry the same
      // details a delivery does. Anything missing here would quietly create a product with
      // no season or no Tan length when the goods arrive.
      season: String(item.season ?? product?.season ?? existingLine?.season ?? '').trim(),
      size: String(item.size ?? product?.size ?? existingLine?.size ?? '').trim(),
      metersPerTan: Number(item.metersPerTan ?? product?.metersPerTan ?? existingLine?.metersPerTan ?? 0) || 0,
      orderedQty,
      receivedQty: Number(existingLine?.receivedQty || 0),
      damagedQty: Number(existingLine?.damagedQty || 0),
      note: String(item.note ?? existingLine?.note ?? '').trim(),
    }
  })
  // Receiving refuses a Tan without its type and length, so an order that is missing them
  // could be placed and then never received. It is caught here, while it can still be fixed.
  for (const line of lines) {
    if (line.productType !== 'tan') continue
    if (!line.tanType) throw new Error(`${line.productName} is a Tan, so it needs a Tan type before it can be ordered.`)
    if (!(line.metersPerTan > 0)) throw new Error(`${line.productName} needs its meters per Tan before it can be ordered.`)
  }
  return lines
}

const purchaseOrderStatus = (items, fallback) => {
  const settled = items.every((item) => orderLineSettled(item) >= Number(item.orderedQty || 0))
  if (settled) return 'completed'
  return items.some((item) => orderLineSettled(item) > 0) ? 'partial' : fallback || 'ordered'
}

function payAdvance(database, order, advance) {
  const cash = amountOf(advance?.cash || 0)
  const bank = amountOf(advance?.bank || 0)
  const cheque = amountOf(advance?.cheque || 0)
  if (cash + bank + cheque <= 0) return { database, payment: null }
  if (cash + bank + cheque > order.total + 0.005) throw new Error('The advance cannot be more than the value of the order.')
  const paid = recordAccountPayment(database, {
    accountType: 'supplier',
    accountId: order.supplierId,
    method: 'split',
    payments: { cash, bank, cheque },
    cheques: advance.cheques || [],
    bankDetails: advance.bankDetails || null,
    date: order.date,
    referenceId: order.id,
    note: String(advance.note || '').trim() || `Advance against ${order.orderNumber}`,
    idempotencyKey: advance.idempotencyKey || '',
  })
  return { database: paid.database, payment: paid.record }
}

export function createPurchaseOrder(database, input) {
  const supplier = database.suppliers.find((entry) => entry.id === input.supplierId)
  if (!supplier) throw new Error('Choose a supplier for this purchase order.')
  const items = purchaseOrderLines(database, input.items)
  const orderNumber = nextDocumentNumber(database, 'purchaseOrders', 'PO')
  const order = record('purchase-order', {
    orderNumber,
    supplierId: supplier.id,
    supplier: supplier.name,
    date: dateOf(input.date),
    expectedDate: input.expectedDate ? dateOf(input.expectedDate) : '',
    biltyNumber: String(input.biltyNumber ?? input.biltyNo ?? '').trim(),
    note: String(input.note || '').trim(),
    status: 'ordered',
    items,
    total: items.reduce((sum, item) => sum + orderLineTotal(item), 0),
    receivingLogs: [],
    advancePaymentIds: [],
  })
  let next = {
    ...database,
    purchaseOrders: [order, ...(database.purchaseOrders || [])],
    counters: { ...database.counters, purchaseOrders: Number(database.counters?.purchaseOrders || 0) + 1 },
  }
  const { database: afterAdvance, payment } = payAdvance(next, order, input.advance)
  next = afterAdvance
  if (payment) {
    next = { ...next, purchaseOrders: next.purchaseOrders.map((entry) => entry.id === order.id ? { ...entry, advancePaymentIds: [payment.id] } : entry) }
  }
  next = { ...next, auditHistory: addAudit(next, 'purchase-order', order.id, `Purchase order ${orderNumber} placed with ${supplier.name}`) }
  return { database: next, record: next.purchaseOrders.find((entry) => entry.id === order.id) }
}

export function receivePurchaseOrder(database, input) {
  const order = (database.purchaseOrders || []).find((entry) => entry.id === input.orderId)
  if (!order) throw new Error('The purchase order could not be found.')
  if (order.status === 'cancelled') throw new Error('This purchase order was cancelled.')
  const arrivals = new Map()
  for (const line of Array.isArray(input.items) ? input.items : []) {
    const item = order.items.find((entry) => entry.lineId === (line.lineId || line.itemId))
    if (!item) throw new Error('That item is not on this purchase order.')
    const receivedQty = Number(line.receivedQty || 0)
    const damagedQty = Number(line.damagedQty || 0)
    if (receivedQty < 0 || damagedQty < 0) throw new Error('Received and damaged quantities cannot be negative.')
    if (!receivedQty && !damagedQty) continue
    if (orderLineSettled(item) + receivedQty + damagedQty > Number(item.orderedQty || 0) + 0.005) {
      throw new Error(`More ${item.productName} is arriving than was ordered.`)
    }
    arrivals.set(item.lineId, { receivedQty, damagedQty })
  }
  if (!arrivals.size) throw new Error('Enter what arrived before saving.')

  let next = database
  let purchase = null
  const arriving = order.items.filter((item) => (arrivals.get(item.lineId)?.receivedQty || 0) > 0)
  if (arriving.length) {
    const received = receivePurchase(next, {
      supplierId: order.supplierId,
      date: input.date,
      padNumber: String(input.biltyNumber ?? order.biltyNumber ?? '').trim(),
      items: arriving.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        code: item.code,
        brandName: item.brandName,
        productType: item.productType,
        tanType: item.tanType,
        // Receiving names a Tan product after its Tan name, and works the per-meter prices
        // out from the length, so the order has to hand both over.
        tanName: item.productType === 'tan' ? item.productName : undefined,
        metersPerTan: item.metersPerTan,
        season: item.season,
        size: item.size,
        quantity: arrivals.get(item.lineId).receivedQty,
        unitCost: item.unitPrice,
        salePrice: item.salePrice,
      })),
      payments: input.payments || {},
      bankDetails: input.bankDetails || null,
      cheques: input.cheques || [],
      idempotencyKey: input.idempotencyKey || '',
    })
    next = received.database
    purchase = received.record
  }

  // A line that had no product of its own now has one, created by the receiving above, so the
  // next lot against the same line adds to that product instead of making another.
  const productByLine = new Map()
  if (purchase) arriving.forEach((item, index) => {
    const line = (purchase.items || [])[index]
    if (line?.productId) productByLine.set(item.lineId, line.productId)
  })

  const items = order.items.map((item) => {
    const arrival = arrivals.get(item.lineId)
    if (!arrival) return item
    return {
      ...item,
      productId: item.productId || productByLine.get(item.lineId) || null,
      receivedQty: Number(item.receivedQty || 0) + arrival.receivedQty,
      damagedQty: Number(item.damagedQty || 0) + arrival.damagedQty,
    }
  })
  const log = {
    id: makeId('receiving-log'),
    date: dateOf(input.date),
    purchaseId: purchase?.id || '',
    batchNumber: purchase?.batchNumber || '',
    biltyNumber: String(input.biltyNumber ?? order.biltyNumber ?? '').trim(),
    note: String(input.note || '').trim(),
    items: [...arrivals.entries()].map(([lineId, value]) => ({ lineId, ...value })),
  }
  const updated = {
    ...order,
    items,
    biltyNumber: String(input.biltyNumber ?? order.biltyNumber ?? '').trim(),
    status: purchaseOrderStatus(items, order.status),
    receivingLogs: [log, ...(order.receivingLogs || [])],
  }
  next = { ...next, purchaseOrders: next.purchaseOrders.map((entry) => entry.id === order.id ? updated : entry) }
  next = { ...next, auditHistory: addAudit(next, 'purchase-order-received', order.id, `Stock received against ${order.orderNumber}`) }
  return { database: next, record: updated }
}

export function updatePurchaseOrder(database, input) {
  const order = (database.purchaseOrders || []).find((entry) => entry.id === input.orderId)
  if (!order) throw new Error('The purchase order could not be found.')
  if (order.status === 'completed') throw new Error('This purchase order is complete, so it can no longer be edited.')
  if (order.status === 'cancelled') throw new Error('This purchase order was cancelled.')
  const items = Array.isArray(input.items) && input.items.length ? purchaseOrderLines(database, input.items, order.items) : order.items
  // Dropping a line that already has goods against it would lose that history.
  for (const previous of order.items) {
    if (orderLineSettled(previous) > 0 && !items.some((item) => item.lineId === previous.lineId)) {
      throw new Error(`${previous.productName} has already arrived against this order, so it cannot be removed.`)
    }
  }
  const updated = {
    ...order,
    items,
    expectedDate: input.expectedDate === undefined ? order.expectedDate : input.expectedDate ? dateOf(input.expectedDate) : '',
    biltyNumber: input.biltyNumber === undefined ? order.biltyNumber : String(input.biltyNumber).trim(),
    note: input.note === undefined ? order.note : String(input.note).trim(),
    total: items.reduce((sum, item) => sum + orderLineTotal(item), 0),
    status: purchaseOrderStatus(items, order.status),
  }
  const next = { ...database, purchaseOrders: database.purchaseOrders.map((entry) => entry.id === order.id ? updated : entry) }
  return { database: { ...next, auditHistory: addAudit(next, 'purchase-order-updated', order.id, `Purchase order ${order.orderNumber} updated`) }, record: updated }
}

export function cancelPurchaseOrder(database, input) {
  const order = (database.purchaseOrders || []).find((entry) => entry.id === input.orderId)
  if (!order) throw new Error('The purchase order could not be found.')
  // Money and stock are never unwound from here. Reversing them silently is how a khata ends
  // up disagreeing with the shop, so the user is sent to the screen that owns each of them.
  if ((order.receivingLogs || []).length) throw new Error('Stock has already arrived against this order. Return it from the supplier return screen instead of deleting the order.')
  if ((order.advancePaymentIds || []).length) throw new Error('An advance was paid against this order. Settle that payment with the supplier before deleting the order.')
  const next = { ...database, purchaseOrders: database.purchaseOrders.filter((entry) => entry.id !== order.id) }
  return { database: { ...next, auditHistory: addAudit(next, 'purchase-order-cancelled', order.id, `Purchase order ${order.orderNumber} deleted`) }, record: order }
}
