const { z } = require('zod');

const orderItemSchema = z.object({
  productId: z.string({
    required_error: 'Product ID is required',
  }).uuid('Invalid product ID format (must be UUID)'),
  quantity: z.number({
    required_error: 'Quantity is required',
  }).int('Quantity must be an integer').positive('Quantity must be positive'),
  unitType: z.enum(['PIECE', 'BOX'], {
    errorMap: () => ({ message: "Unit type must be either 'PIECE' or 'BOX'" }),
  }),
});

const createOrderSchema = z.object({
  storeId: z.string({
    required_error: 'Store ID is required',
  }).uuid('Invalid store ID format (must be UUID)'),
  paidAmount: z.number().nonnegative('Paid amount cannot be negative').default(0),
  discountType: z.enum(['FIXED', 'PERCENT']).optional().default('FIXED'),
  discountValue: z.number().nonnegative('Discount value cannot be negative').optional().default(0),
  idempotencyKey: z.string().max(128).optional(),
  items: z.array(orderItemSchema).min(1, 'Order must contain at least one item'),
});

const returnItemSchema = z.object({
  orderItemId: z.string({
    required_error: 'Order item ID is required',
  }).uuid('Invalid order item ID format (must be UUID)'),
  quantity: z.number({
    required_error: 'Quantity is required',
  }).int('Quantity must be an integer').positive('Quantity must be positive'),
});

const returnOrderSchema = z.object({
  reason: z.string().trim().max(500).optional().default("Mijoz qaytardi"),
  items: z.array(returnItemSchema).min(1, 'Kamida bitta mahsulot tanlanishi kerak'),
});

module.exports = {
  createOrderSchema,
  returnOrderSchema,
};
