const orderService = require('../services/orderService');
const { createOrderSchema, returnOrderSchema } = require('../validations/orderValidation');
const catchAsync = require('../utils/catchAsync');

const orderController = {
  createOrder: catchAsync(async (req, res, next) => {
    // 1. Validate request body
    const validatedData = createOrderSchema.parse(req.body);

    // 2. Call service (Handles transactional stock deductions & debt logic)
    const userId = req.user ? req.user.id : null;
    const order = await orderService.createOrder(validatedData, userId);

    // 3. Send response
    res.status(201).json({
      status: 'success',
      data: {
        order,
      },
    });
  }),

  returnOrder: catchAsync(async (req, res, next) => {
    const validatedData = returnOrderSchema.parse(req.body);
    const userId = req.user ? req.user.id : null;

    const result = await orderService.returnOrder(req.params.id, validatedData, userId);

    res.status(200).json({
      status: 'success',
      data: result,
    });
  }),
};

module.exports = orderController;
