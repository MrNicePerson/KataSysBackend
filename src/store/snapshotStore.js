import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import { createEmptyDatabase, runDatabaseCommand } from '../domain/businessLogic.js'
import { ARRAY_COLLECTIONS, OBJECT_KEYS, Meta, collectionModels } from '../models/documents.js'

let cache = null
let queue = Promise.resolve()
const SNAPSHOT_JOURNAL_ID = 'pending-snapshot-save'
const RECOVERY_JOURNAL_ID = 'pending-bulk-recovery'
const RECOVERY_COLLECTIONS = ['customers', 'payments', 'auditHistory']

function stripMongo(doc) {
  if (!doc) return doc
  const row = { ...doc }
  delete row._id
  delete row.__v
  return row
}

async function replaceCollection(name, rows) {
  const Model = collectionModels[name]
  await Model.deleteMany({})
  if (rows?.length) await Model.insertMany(rows, { ordered: false })
}

async function recoverPendingRecovery() {
  const pending = await Meta.findOne({ id: RECOVERY_JOURNAL_ID }).lean()
  if (!pending) return
  for (const name of RECOVERY_COLLECTIONS) await replaceCollection(name, pending.value[name])
  await Meta.deleteOne({ id: RECOVERY_JOURNAL_ID })
  cache = null
}

export async function loadSnapshot() {
  await recoverPendingRecovery()
  const pendingSnapshot = await Meta.findOne({ id: SNAPSHOT_JOURNAL_ID }).lean()
  if (pendingSnapshot) {
    await persistSnapshot(pendingSnapshot.value)
    await Meta.deleteOne({ id: SNAPSHOT_JOURNAL_ID })
  }
  await collectionModels.purchases.init()
  const empty = createEmptyDatabase()
  const snapshot = { ...empty }
  await Promise.all(ARRAY_COLLECTIONS.map(async (name) => {
    const rows = await collectionModels[name].find({}).lean()
    snapshot[name] = rows.map(stripMongo)
  }))
  const meta = await Meta.find({ id: { $in: OBJECT_KEYS } }).lean()
  for (const item of meta) snapshot[item.id] = item.value || empty[item.id]
  snapshot.version = empty.version
  if (reconcileReceivedStock(snapshot)) {
    await Meta.create({ id: SNAPSHOT_JOURNAL_ID, value: snapshot })
    try {
      await persistSnapshot(snapshot)
      await Meta.deleteOne({ id: SNAPSHOT_JOURNAL_ID })
    } catch (error) {
      cache = null
      throw error
    }
  }
  cache = snapshot
  return snapshot
}

// Products are looked up twice for every received line: once by id, once by the purchase
// and batch a line belongs to. Both used to scan the whole products array, so a reload cost
// purchases x lines x products and grew with the square of the shop's history. These two
// indexes answer the same two questions by key. A product created further down is added to
// them straight away, so a later line sees exactly what a fresh scan would have seen.
export function indexProducts(products = []) {
  const byId = new Map()
  const byBatch = new Map()
  const add = (product) => {
    byId.set(product.id, product)
    const batch = String(product.batchNumber || '').trim().toLowerCase()
    if (!byBatch.has(product.purchaseId)) byBatch.set(product.purchaseId, new Map())
    const batches = byBatch.get(product.purchaseId)
    const group = batches.get(batch)
    if (group) group.push(product)
    else batches.set(batch, [product])
  }
  for (const product of products) add(product)
  const inBatch = (purchaseId, batch) => byBatch.get(purchaseId)?.get(batch) || []
  return { byId, inBatch, add }
}

function reconcileReceivedStock(snapshot) {
  let changed = false
  const lookup = indexProducts(snapshot.products || [])
  for (const purchase of snapshot.purchases || []) {
    for (const [index, item] of (purchase.items || []).entries()) {
      const linkedProduct = item.productId ? lookup.byId.get(item.productId) : null
      if (linkedProduct) {
        // Restore Tan metadata only from an explicitly Tan-typed purchase line.
        // Keep any valid product values so later edits are never overwritten.
        if (item.productType === 'tan' && Number(item.metersPerTan) > 0) {
          const metersPerTan = Number(item.metersPerTan)
          const buyPricePerMeter = item.buyPricePerMeter != null
            ? Number(item.buyPricePerMeter)
            : Number(item.unitCost) / metersPerTan
          const salePricePerMeter = item.salePricePerMeter != null
            ? Number(item.salePricePerMeter)
            : Number(item.salePrice) / metersPerTan
          if (linkedProduct.productType !== 'tan') {
            linkedProduct.productType = 'tan'
            changed = true
          }
          if (!linkedProduct.tanType && item.tanType) {
            linkedProduct.tanType = item.tanType
            changed = true
          }
          if (!(Number(linkedProduct.metersPerTan) > 0)) {
            linkedProduct.metersPerTan = metersPerTan
            changed = true
          }
          if (linkedProduct.buyPricePerMeter == null || Number(linkedProduct.buyPricePerMeter) === 0) {
            if (Number.isFinite(buyPricePerMeter) && buyPricePerMeter >= 0) {
              linkedProduct.buyPricePerMeter = buyPricePerMeter
              changed = true
            }
          }
          if (linkedProduct.salePricePerMeter == null || Number(linkedProduct.salePricePerMeter) === 0) {
            if (Number.isFinite(salePricePerMeter) && salePricePerMeter >= 0) {
              linkedProduct.salePricePerMeter = salePricePerMeter
              changed = true
            }
          }
          if (linkedProduct.averageCost == null && item.unitCost != null) {
            linkedProduct.averageCost = Number(item.unitCost)
            changed = true
          }
          if (linkedProduct.salePrice == null && item.salePrice != null) {
            linkedProduct.salePrice = Number(item.salePrice)
            changed = true
          }
        }
        // Stock & products and New Sale both hide inactive records. A legacy
        // receipt can still point at one that has positive stock, so restore
        // visibility without changing its quantity or recorded sale history.
        if (linkedProduct.active === false && !linkedProduct.archivedAt && Number(linkedProduct.stockQuantity || 0) > 0) {
          linkedProduct.active = true
          changed = true
        }
        continue
      }
      const itemCode = String(item.code || item.articleNumber || '').trim().toLowerCase()
      const itemName = String(item.productName || item.name || '').trim().toLowerCase()
      const itemBatch = String(item.batchNumber || purchase.batchNumber || '').trim().toLowerCase()
      const candidates = lookup.inBatch(purchase.id, itemBatch).filter((product) => {
        const productCode = String(product.code || product.articleNumber || '').trim().toLowerCase()
        const productName = String(product.name || product.productName || '').trim().toLowerCase()
        return (!itemCode || productCode === itemCode) && (!itemName || productName === itemName)
      })
      if (candidates.length === 1) {
        item.productId = candidates[0].id
        changed = true
        if (candidates[0].active === false && !candidates[0].archivedAt && Number(candidates[0].stockQuantity || 0) > 0) {
          candidates[0].active = true
        }
        continue
      }
      if (candidates.length > 1 || !(Number(item.quantity) > 0)) continue
      const product = {
        id: `product-recovered-${purchase.id}-${item.lineId || index}`,
        name: String(item.productName || item.name || item.code || item.articleNumber || 'Recovered received item'),
        code: String(item.code || item.articleNumber || `recovered-${purchase.id}-${index}`),
        article: String(item.code || item.articleNumber || ''),
        articleNumber: String(item.code || item.articleNumber || ''),
        brandName: String(item.brandName || ''),
        supplierId: purchase.supplierId,
        supplier: purchase.supplier,
        batchNumber: item.batchNumber || purchase.batchNumber || '',
        purchaseId: purchase.id,
        purchaseItemId: item.lineId || '',
        arrivalDate: purchase.date,
        season: item.season || '',
        size: item.size || '',
        rackLocation: item.rackLocation || '',
        productType: item.productType === 'tan' ? 'tan' : 'suit',
        stockQuantity: Number(item.quantity || 0),
        reservedQuantity: 0,
        defectiveQuantity: 0,
        averageCost: Number(item.unitCost || 0),
        salePrice: Number(item.salePrice || 0),
        active: true,
      }
      if (product.productType === 'tan') Object.assign(product, {
        tanType: item.tanType || '', metersPerTan: Number(item.metersPerTan || 0),
        buyPricePerMeter: Number(item.buyPricePerMeter || 0), salePricePerMeter: Number(item.salePricePerMeter || 0),
      })
      snapshot.products.push(product)
      lookup.add(product)
      item.productId = product.id
      snapshot.stockMovements.push({
        id: `move-recovered-${purchase.id}-${item.lineId || index}`, productId: product.id,
        type: 'purchase', quantity: product.stockQuantity, referenceId: purchase.id,
        date: purchase.date, note: product.batchNumber,
      })
      changed = true
    }
  }
  return changed
}

export async function getSnapshot() {
  if (!cache) await loadSnapshot()
  return cache
}

function validateSnapshot(snapshot) {
  const batches = new Set()
  for (const purchase of snapshot.purchases || []) {
    if (!purchase.batchNumber) continue
    if (batches.has(purchase.batchNumber)) throw new Error('This receiving Batch Number already exists.')
    batches.add(purchase.batchNumber)
  }
}

async function persistSnapshot(snapshot, session = null, baseline = null) {
  validateSnapshot(snapshot)
  const opts = session ? { session } : {}
  const persistCollection = async (name) => {
    const curr = snapshot[name] || []
    const prev = baseline?.[name]
    if (prev && curr === prev) return
    const Model = collectionModels[name]
    if (!prev) {
      await Model.deleteMany({}, opts)
      if (curr.length) await Model.insertMany(curr, { ordered: false, ...opts })
      return
    }
    const prevMap = new Map(prev.map((doc) => [doc.id, doc]))
    const currMap = new Map(curr.map((doc) => [doc.id, doc]))
    const ops = []
    for (const doc of curr) {
      const old = prevMap.get(doc.id)
      if (!old) ops.push({ insertOne: { document: doc } })
      else if (doc !== old && JSON.stringify(doc) !== JSON.stringify(old)) ops.push({ replaceOne: { filter: { id: doc.id }, replacement: doc, upsert: true } })
    }
    const removedIds = prev.filter((doc) => !currMap.has(doc.id)).map((doc) => doc.id)
    if (removedIds.length) ops.push({ deleteMany: { filter: { id: { $in: removedIds } } } })
    if (ops.length) await Model.bulkWrite(ops, { ordered: false, ...opts })
  }
  await Promise.all(ARRAY_COLLECTIONS.map(persistCollection))
  await Promise.all(OBJECT_KEYS.map((key) => Meta.replaceOne(
    { id: key },
    { id: key, value: snapshot[key] || {} },
    { upsert: true, ...opts },
  )))
  if (!session) cache = snapshot
}

async function persistBulkRecovery(current, next) {
  const before = Object.fromEntries(RECOVERY_COLLECTIONS.map((name) => [name, current[name]]))
  await Meta.create({ id: RECOVERY_JOURNAL_ID, value: before })
  try {
    for (const name of RECOVERY_COLLECTIONS) await replaceCollection(name, next[name])
    await Meta.deleteOne({ id: RECOVERY_JOURNAL_ID })
    cache = next
  } catch (error) {
    cache = null
    try {
      await recoverPendingRecovery()
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Recovery save failed; the pending journal will restore the previous balances on the next load.')
    }
    throw error
  }
}

export function withLock(work) {
  const run = queue.then(work, work)
  queue = run.then(() => undefined, () => undefined)
  return run
}

function describeAuditType(type, description = '') {
  // An expense edit quotes the old and new text the shop typed, which can name a supplier or a
  // sale. Only its type may decide where the entry is filed.
  const value = (type === 'expense-update' ? type : `${type} ${description}`).toLowerCase()
  const module = value.includes('sale') ? 'Sales'
    : value.includes('purchase') || value.includes('receiv') ? 'Purchases'
      : value.includes('stock') || value.includes('product') ? 'Stock'
        : value.includes('supplier') ? 'Suppliers'
          : value.includes('customer') || value.includes('return') ? 'Customers / Returns'
            : value.includes('cheque') ? 'Cheques'
              : value.includes('daily') || value.includes('closing') ? 'Daily Open & Closing'
                : value.includes('bank') || value.includes('finance') || value.includes('payment') || value.includes('expense') ? 'Payments & Finance'
                  : value.includes('user') || value.includes('permission') ? 'Users & Permissions'
                    : value.includes('setting') ? 'Settings'
                      : value.includes('notification') ? 'Notifications'
                        : 'General'
  const action = /delet|remov|discard|cancel/.test(value) ? 'Deleted'
    : /updat|edit|correct|reschedul|status|mark|approv|clear|bounce/.test(value) ? 'Updated'
      : /login/.test(value) ? 'Login'
        : /logout|sign out/.test(value) ? 'Logout'
          : /creat|record|sav|receiv|held|added|created/.test(value) ? 'Created'
            : 'Activity'
  return { module, action }
}

// Commands that only add a record. Nothing already saved is overwritten, the domain
// re-checks stock, prices and balances against the live snapshot, and the sync key stops a
// repeat, so another user's unrelated write must not block them. Anything that edits or
// deletes an existing record is absent on purpose: there a stale form could undo someone
// else's change, so it keeps the strict revision check. A command not listed here is
// treated as an edit.
const appendOnlyCommands = new Set([
  'create-sale',
  'receive-purchase',
  'create-purchase-order',
  'receive-purchase-order',
  'create-tan-type',
  'account-payment',
  'customer-balance-adjustment',
  'expense',
  'hold-order',
  'create-customer',
  'create-supplier',
  'create-product',
  'create-defective-stock',
  'daily-record',
  'create-bank-account',
  'bank-transaction',
  'create-claim',
  'create-cheque',
  'finance',
  'create-installment',
])

export function requiresUnchangedData(command) {
  return !appendOnlyCommands.has(command)
}

export async function runCommand(command, input = {}, actor = null, syncKey = '', syncRevision) {
  return withLock(async () => {
    const current = await loadSnapshot()
    const syncOwner = String(actor?._id || actor?.id || '')
    const syncFingerprint = createHash('sha256').update(JSON.stringify({ command, input })).digest('hex')
    if (syncKey) {
      if (!syncOwner || !/^[a-zA-Z0-9-]{16,100}$/.test(syncKey)) throw new Error('Invalid sync identity.')
      const previous = (current.syncReceipts || []).find((entry) => entry.id === `${syncOwner}:${syncKey}`)
      if (previous) {
        if (previous.fingerprint !== syncFingerprint) throw new Error('This sync key belongs to a different operation.')
        return previous.result
      }
      const revision = Number(current.syncState?.revision || 0)
      if (requiresUnchangedData(command) && (syncRevision == null || Number(syncRevision) !== revision)) {
        const error = new Error('Data changed since this form was loaded. Refresh and review the entry before saving again.')
        error.syncRejected = true
        error.syncRevision = revision
        throw error
      }
    }
    const baseline = structuredClone(current)
    let result
    try { result = runDatabaseCommand(current, command, input, { actor }) }
    catch (error) { error.syncRejected = true; throw error }
    result.database.syncState = { revision: Number(current.syncState?.revision || 0) + 1 }
    if (syncKey) result.database.syncReceipts = [...(current.syncReceipts || []), { id: `${syncOwner}:${syncKey}`, fingerprint: syncFingerprint, result: result.record }]
    if (actor && command !== 'restore-backup') {
      const previousIds = new Set((current.auditHistory || []).map((entry) => entry.id))
      result.database.auditHistory = result.database.auditHistory.map((entry) => {
        if (previousIds.has(entry.id) || entry.userId) return entry
        const { module, action } = describeAuditType(entry.type, entry.description)
        return { ...entry, module, action, userId: String(actor._id || actor.id || ''), userName: actor.name || '' }
      })
    }
    if (command === 'bulk-recovery' && !syncKey) {
      await persistBulkRecovery(current, result.database)
    } else {
      const topologyType = mongoose.connection.getClient()?.topology?.description?.type
      if (topologyType === 'ReplicaSetWithPrimary' || topologyType === 'Sharded') {
        const session = await mongoose.startSession()
        try {
          await session.withTransaction(async () => {
            await persistSnapshot(result.database, session, baseline)
          })
          cache = result.database
        } catch (error) {
          cache = null
          throw error
        } finally {
          await session.endSession()
        }
      } else {
        await Meta.create({ id: SNAPSHOT_JOURNAL_ID, value: current })
        try {
          await persistSnapshot(result.database, null, baseline)
          await Meta.deleteOne({ id: SNAPSHOT_JOURNAL_ID })
        } catch (error) {
          cache = null
          await loadSnapshot()
          throw error
        }
      }
    }
    return result.record
  })
}

export async function appendAuditEntry({ type, referenceId = '', description, details = null }, actor = null) {
  return withLock(async () => {
    const current = await getSnapshot()
    const { module, action } = describeAuditType(type, description)
    const id = `audit-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
    const entry = {
      id,
      type,
      module,
      action,
      referenceId,
      description,
      details,
      date: new Date().toISOString(),
      userId: String(actor?._id || actor?.id || ''),
      userName: actor?.name || '',
    }
    await collectionModels.auditHistory.create(entry)
    cache = { ...current, auditHistory: [...(current.auditHistory || []), entry] }
    return entry
  })
}

export async function replaceSnapshot(snapshot) {
  return withLock(async () => {
    await persistSnapshot(snapshot)
    return snapshot
  })
}
