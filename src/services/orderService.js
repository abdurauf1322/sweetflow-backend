const prisma = require('../utils/prisma');
const storeRepository = require('../repositories/storeRepository');
const productRepository = require('../repositories/productRepository');
const orderRepository = require('../repositories/orderRepository');
const AppError = require('../utils/AppError');

// Idempotency / duplicate-submission guard (stores in-flight promises and recent results)
const orderDedupeCache = new Map();
const ORDER_DEDUPE_TTL_MS = 2 * 60 * 1000; // 2 minutes

const cleanupDedupeCache = () => {
  const now = Date.now();
  for (const [key, entry] of orderDedupeCache.entries()) {
    if (now - entry.createdAt > ORDER_DEDUPE_TTL_MS) {
      orderDedupeCache.delete(key);
    }
  }
};

const orderService = {
  async createOrder(orderInput, userId = null) {
    cleanupDedupeCache();

    const { idempotencyKey } = orderInput;
    const itemsSig = (orderInput.items || [])
      .map((i) => `${i.productId}:${i.unitType}:${i.quantity}`)
      .sort()
      .join('|');
    const dedupeKey = idempotencyKey
      ? `idem:${userId || 'anon'}:${idempotencyKey}`
      : `sig:${userId || 'anon'}:${orderInput.storeId}:${orderInput.paidAmount || 0}:${orderInput.discountType || 'FIXED'}:${orderInput.discountValue || 0}:${itemsSig}`;

    const existingEntry = orderDedupeCache.get(dedupeKey);
    if (existingEntry) {
      // For idempotencyKey, return cached/in-flight result within TTL;
      // For signature fallback (no idempotencyKey), deduplicate concurrent or <5s identical bursts
      if (idempotencyKey || existingEntry.inFlight || (Date.now() - existingEntry.createdAt < 5000)) {
        if (existingEntry.result) return existingEntry.result;
        if (existingEntry.promise) return existingEntry.promise;
      }
    }

    const executionPromise = this._executeCreateOrder(orderInput, userId);
    orderDedupeCache.set(dedupeKey, {
      inFlight: true,
      promise: executionPromise,
      result: null,
      createdAt: Date.now(),
    });

    try {
      const result = await executionPromise;
      orderDedupeCache.set(dedupeKey, {
        inFlight: false,
        promise: null,
        result,
        createdAt: Date.now(),
      });
      return result;
    } catch (error) {
      orderDedupeCache.delete(dedupeKey);
      throw error;
    }
  },

  async _executeCreateOrder(orderInput, userId = null) {
    try {
      const { storeId, items, discountType, discountValue } = orderInput;
      const paidAmount = Number(orderInput.paidAmount || 0);
      const discType = discountType || 'FIXED';
      const discValue = Number(discountValue || 0);

      // 1. Fetch Store
      const store = await storeRepository.findById(storeId);
      if (!store) {
        throw new AppError(`Store with ID ${storeId} not found`, 404);
      }

      const processedItems = [];
      let orderTotalAmount = 0;

      // 2. Validate products and calculate prices/stock updates
      for (const item of items) {
        const product = await productRepository.findById(item.productId);
        if (!product) {
          throw new AppError(`Product with ID ${item.productId} not found`, 404);
        }

        // Calculate quantity in pieces (pieces) with fallbacks
        let piecesNeeded = Number(item.quantity || 0);
        let itemPrice = Number(product.unitPrice || 0);

        if (item.unitType === 'BOX') {
          piecesNeeded = Number(item.quantity || 0) * Number(product.quantityInBox || 1);
          itemPrice = Number(product.boxPrice || 0);
        }

        // Check stock defensively
        const availableStock = Number(product.stockCount || 0);
        if (availableStock < piecesNeeded) {
          throw new AppError(
            `Insufficient stock for product '${product.name}'. Requested: ${item.quantity} ${item.unitType}(s) [Total ${piecesNeeded} pieces], Available: ${availableStock} pieces`,
            400
          );
        }

        const itemTotalPrice = Number(item.quantity || 0) * itemPrice;
        orderTotalAmount += itemTotalPrice;

        processedItems.push({
          productId: product.id,
          name: product.name,
          quantity: item.quantity,
          unitType: item.unitType,
          price: itemPrice,
          totalPrice: itemTotalPrice,
          currentStock: availableStock,
          newStock: Math.max(0, availableStock - piecesNeeded),
        });
      }

      const subtotal = orderTotalAmount;
      let discountAmount = 0;
      if (discType === 'PERCENT') {
        discountAmount = subtotal * (discValue / 100);
      } else {
        discountAmount = discValue;
      }
      
      if (discountAmount > subtotal) {
        discountAmount = subtotal;
      }
      
      orderTotalAmount = Math.max(0, subtotal - discountAmount);
      const debtAmount = Math.max(0, orderTotalAmount - paidAmount);

      // 3. Verify Credit Limit
      if (debtAmount > 0) {
        const currentDebt = Number(store.currentDebt || 0);
        const creditLimit = Number(store.creditLimit || 0);
        if (currentDebt + debtAmount > creditLimit) {
          throw new AppError(
            `Order failed: Store credit limit exceeded. Current Debt: ${currentDebt}, Credit Limit: ${creditLimit}, Requested Order Debt: ${debtAmount}`,
            400
          );
        }
      }

      // 4. Calculate Due Date defensively
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + Number(store.paymentDays || 0));

      // Determine status
      let status = 'PENDING';
      if (debtAmount === 0) {
        status = 'PAID';
      } else if (paidAmount > 0) {
        status = 'PARTIALLY_PAID';
      }

      // 5. Execute Transaction (Optimized atomic updates)
      const result = await prisma.$transaction(async (tx) => {
        // c. Save supply order first
        const newOrder = await tx.supplyOrder.create({
          data: {
            storeId,
            subtotal,
            discountType: discType,
            discountValue: discValue,
            discountAmount,
            totalAmount: orderTotalAmount,
            debtAmount,
            dueDate,
            status,
            createdById: userId,
            items: {
              create: processedItems.map(item => ({
                productId: item.productId,
                quantity: item.quantity,
                unitType: item.unitType,
                price: item.price,
                totalPrice: item.totalPrice,
              })),
            },
          },
          include: { items: { include: { product: true } }, store: true },
        });

        // a. Decrement stock counts atomically
        for (const item of processedItems) {
          const qtyToReduce = Math.max(0, item.currentStock - item.newStock);
          await tx.product.update({
            where: { id: item.productId },
            data: {
              stockCount: {
                decrement: qtyToReduce
              }
            }
          });
        }

        // b. Increment store debt atomically
        if (debtAmount > 0) {
          await tx.store.update({
            where: { id: storeId },
            data: {
              currentDebt: {
                increment: debtAmount
              }
            }
          });
        }

        // d. Update system balance with the paid amount and record payment
        if (paidAmount > 0) {
          await tx.paymentHistory.create({
            data: {
              storeId,
              amount: paidAmount,
              type: 'ORDER_PAYMENT',
              paymentMethod: 'CASH',
              note: "Buyurtma sotilishi vaqtidagi to'lov",
            }
          });

          const balanceService = require('./balanceService');
          await balanceService.updateBalance(paidAmount, tx);
        }

        return newOrder;
      }, { maxWait: 10000, timeout: 15000 });

      // 6. Telegram Botga Chek yuborish (Xato bersa ham buyurtma bekor bo'lmasligi kerak)
      try {
        if (store && store.telegramChatId) {
          const telegramService = require('./telegramService');
          telegramService.sendOrderInvoice(store.telegramChatId, result, store)
            .catch(botErr => console.error("⚠️ Telegramga chek yuborishda xato (buyurtma saqlandi):", botErr.message));
        }
      } catch (botErr) {
        console.error("⚠️ Telegram xizmati chaqirilganda sinxron xatolik (buyurtma saqlandi):", botErr);
      }

      return result;
    } catch (error) {
      console.error("ORDER_CREATE_ERROR:", error);
      throw error;
    }
  },

  async returnOrder(orderId, returnInput, userId = null) {
    const { items, reason } = returnInput;
    const balanceService = require('./balanceService');

    const result = await prisma.$transaction(async (tx) => {
      // 1. Fetch order with items, products and store
      const order = await tx.supplyOrder.findUnique({
        where: { id: orderId },
        include: {
          items: {
            include: { product: true },
          },
          store: true,
        },
      });

      if (!order) {
        throw new AppError(`Buyurtma topilmadi (ID: ${orderId})`, 404);
      }

      if (order.status === 'CANCELLED' || order.status === 'RETURNED') {
        throw new AppError("Ushbu buyurtma allaqachon bekor qilingan yoki to'liq qaytarilgan", 400);
      }

      // 2. Validate return items and quantities
      const orderItemMap = new Map(order.items.map((item) => [item.id, item]));
      const requestedQtyByItemId = new Map();

      for (const reqItem of items) {
        const orderItem = orderItemMap.get(reqItem.orderItemId);
        if (!orderItem) {
          throw new AppError(`Buyurtma tarkibida bunday mahsulot topilmadi (${reqItem.orderItemId})`, 400);
        }
        const prevRequested = requestedQtyByItemId.get(reqItem.orderItemId) || 0;
        const totalRequestedForItem = prevRequested + Number(reqItem.quantity);
        const alreadyReturned = Number(orderItem.returnedQuantity || 0);
        const availableToReturn = Number(orderItem.quantity) - alreadyReturned;

        if (totalRequestedForItem < 1 || totalRequestedForItem > availableToReturn) {
          throw new AppError(
            `'${orderItem.product?.name || 'Mahsulot'}' uchun qaytariladigan miqdor noto'g'ri. Qolgan miqdor: ${availableToReturn}`,
            400
          );
        }

        requestedQtyByItemId.set(reqItem.orderItemId, totalRequestedForItem);
      }

      // 3. Calculate proportional discount and return totals
      const rawSubtotal = Number(order.subtotal || 0);
      const orderSubtotal = rawSubtotal > 0
        ? rawSubtotal
        : order.items.reduce((sum, i) => sum + Number(i.totalPrice || 0), 0);
      const orderDiscount = Number(order.discountAmount || 0);
      const discountRatio = orderSubtotal > 0 ? Math.min(1, orderDiscount / orderSubtotal) : 0;

      const allItemsFullyReturned = order.items.every((item) => {
        const reqQty = requestedQtyByItemId.get(item.id) || 0;
        const alreadyReturned = Number(item.returnedQuantity || 0);
        return (alreadyReturned + reqQty) >= Number(item.quantity);
      });

      const processedReturnItems = [];
      let calculatedReturnSum = 0;

      for (const [orderItemId, returnQty] of requestedQtyByItemId.entries()) {
        const orderItem = orderItemMap.get(orderItemId);
        const unitPrice = Number(orderItem.price || 0);
        const grossReturn = unitPrice * returnQty;
        const netReturn = Math.round(grossReturn * (1 - discountRatio));
        const qtyInBox = Number(orderItem.product?.quantityInBox || 1);
        const piecesToReturn = orderItem.unitType === 'BOX' ? returnQty * qtyInBox : returnQty;

        calculatedReturnSum += netReturn;

        processedReturnItems.push({
          supplyOrderItemId: orderItem.id,
          productId: orderItem.productId,
          product: orderItem.product,
          quantity: returnQty,
          unitType: orderItem.unitType,
          unitPrice,
          totalPrice: netReturn,
          piecesToReturn,
        });
      }

      const currentOrderTotal = Number(order.totalAmount || 0);
      const totalReturnAmount = allItemsFullyReturned
        ? currentOrderTotal
        : Math.min(currentOrderTotal, calculatedReturnSum);

      // 4. Debt reduction & Cash refund logic
      const currentOrderDebt = Number(order.debtAmount || 0);
      const currentStoreDebt = Number(order.store?.currentDebt || 0);

      const debtReduced = Math.min(totalReturnAmount, currentOrderDebt);
      const storeDebtReduced = Math.min(debtReduced, currentStoreDebt);
      const cashRefunded = Math.max(0, totalReturnAmount - debtReduced);

      if (cashRefunded > 0) {
        const existingBalance = await tx.systemBalance.findFirst();
        const currentBalance = Number(existingBalance?.balance || 0);
        if (currentBalance < cashRefunded) {
          throw new AppError(
            `Kassada qaytarish uchun yetarli mablag' yo'q! Kerakli: ${cashRefunded.toLocaleString()} so'm, Kassada: ${currentBalance.toLocaleString()} so'm`,
            400
          );
        }

        await balanceService.updateBalance(-cashRefunded, tx);

        await tx.paymentHistory.create({
          data: {
            storeId: order.storeId,
            amount: -cashRefunded,
            type: 'RETURN_REFUND',
            paymentMethod: 'CASH',
            note: `Vozvrat uchun naqd qaytarildi (#${order.id.slice(0, 8)})${reason ? `: ${reason}` : ''}`,
          },
        });
      }

      // 5. Update SupplyOrderItem returnedQuantity and Product stockCount
      for (const rItem of processedReturnItems) {
        await tx.supplyOrderItem.update({
          where: { id: rItem.supplyOrderItemId },
          data: {
            returnedQuantity: {
              increment: rItem.quantity,
            },
          },
        });

        const currentStock = Number(rItem.product?.stockCount || 0);
        const minLimit = Number(rItem.product?.minStockLimit || 0);
        const newStock = currentStock + rItem.piecesToReturn;

        await tx.product.update({
          where: { id: rItem.productId },
          data: {
            stockCount: {
              increment: rItem.piecesToReturn,
            },
            ...(newStock > minLimit ? { isLowStockAlertSent: false } : {}),
          },
        });
      }

      // 6. Decrement Store debt
      if (storeDebtReduced > 0) {
        await tx.store.update({
          where: { id: order.storeId },
          data: {
            currentDebt: {
              decrement: storeDebtReduced,
            },
          },
        });
      }

      // 7. Update SupplyOrder totals & status
      const newTotalAmount = Math.max(0, currentOrderTotal - totalReturnAmount);
      const newDebtAmount = Math.max(0, currentOrderDebt - debtReduced);
      const newStatus = allItemsFullyReturned ? 'RETURNED' : 'PARTIALLY_RETURNED';

      const updatedOrder = await tx.supplyOrder.update({
        where: { id: order.id },
        data: {
          totalAmount: newTotalAmount,
          debtAmount: newDebtAmount,
          status: newStatus,
        },
        include: {
          items: { include: { product: true } },
          store: true,
          returns: {
            include: {
              items: { include: { product: true } },
              createdBy: { select: { id: true, name: true, username: true } },
            },
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      // 8. Create OrderReturn audit record
      const orderReturn = await tx.orderReturn.create({
        data: {
          supplyOrderId: order.id,
          storeId: order.storeId,
          totalAmount: totalReturnAmount,
          debtReduced,
          cashRefunded,
          reason: reason || "Mijoz qaytardi",
          createdById: userId,
          items: {
            create: processedReturnItems.map((rItem) => ({
              supplyOrderItemId: rItem.supplyOrderItemId,
              productId: rItem.productId,
              quantity: rItem.quantity,
              unitType: rItem.unitType,
              unitPrice: rItem.unitPrice,
              totalPrice: rItem.totalPrice,
            })),
          },
        },
        include: {
          items: { include: { product: true } },
        },
      });

      return { order: updatedOrder, orderReturn };
    }, { maxWait: 10000, timeout: 15000 });

    return result;
  },
};

module.exports = orderService;
