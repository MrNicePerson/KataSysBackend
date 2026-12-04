import { Router } from 'express'
import { localDateString } from '../domain/businessLogic.js'
import { nextReceivingBatch, receivingLabel } from '../domain/receiving.js'
import { requirePermission } from '../middleware/auth.js'
import { mutate, readSnapshot, send } from './helpers.js'

export const purchasesRouter = Router()
purchasesRouter.use(requirePermission('stock'), readSnapshot)

purchasesRouter.get('/', (req, res) => {
  const { supplierId, q } = req.query
  let rows = req.database.purchases
  if (supplierId) rows = rows.filter((entry) => entry.supplierId === supplierId)
  if (q) {
    const needle = String(q).toLowerCase()
    rows = rows.filter((entry) => `${receivingLabel(entry)} ${entry.reference || ''} ${entry.supplier}`.toLowerCase().includes(needle))
  }
  send(res, rows)
})

// Keep the old receiving-only URL as an alias for existing clients.
purchasesRouter.get(['/next-batch', '/next-number'], (req, res) => {
  const supplier = req.database.suppliers.find((entry) => entry.id === req.query.supplierId)
  if (!supplier) return res.status(400).json({ error: 'Choose a supplier to preview the receiving Batch Number.' })
  send(res, nextReceivingBatch(req.database, supplier, String(req.query.date || localDateString())))
})

// These sit above '/:id' so an order URL is never read as a delivery id.
purchasesRouter.get('/orders', (req, res) => {
  const { supplierId, status } = req.query
  let rows = req.database.purchaseOrders || []
  if (supplierId) rows = rows.filter((entry) => entry.supplierId === supplierId)
  if (status) rows = rows.filter((entry) => entry.status === status)
  send(res, rows)
})

purchasesRouter.post('/orders', mutate('create-purchase-order'))
purchasesRouter.post('/orders/:id/receive', mutate('receive-purchase-order', { input: (req) => ({ ...req.body, orderId: req.params.id }) }))
purchasesRouter.patch('/orders/:id', mutate('update-purchase-order', { status: 200, input: (req) => ({ ...req.body, orderId: req.params.id }) }))
purchasesRouter.delete('/orders/:id', requirePermission('purchases', 'delete'), mutate('cancel-purchase-order', { status: 200, input: (req) => ({ orderId: req.params.id }) }))

purchasesRouter.get('/:id', (req, res) => {
  const purchase = req.database.purchases.find((entry) => entry.id === req.params.id)
  if (!purchase) return res.status(404).json({ error: 'Purchase could not be found.' })
  send(res, purchase)
})

purchasesRouter.post('/', mutate('receive-purchase'))
purchasesRouter.post('/tan-types', mutate('create-tan-type'))
purchasesRouter.patch('/:id', (req, res, next) => {
  if (!req.body?.appendStock && (!req.body?.expectedPurchaseToken || !req.body?.expectedProductTokens)) return res.status(409).json({ error: 'Reload the updated delivery editor before saving.' })
  const purchase = req.database.purchases.find((entry) => entry.id === req.params.id)
  if (!req.body?.appendStock && purchase && Array.isArray(req.body?.items) && req.body.items.length < purchase.items.length) return requirePermission('purchases', 'delete')(req, res, next)
  next()
}, mutate('update-purchase', {
  status: 200,
  input: (req) => ({ ...req.body, purchaseId: req.params.id }),
}))
